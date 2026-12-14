import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createPublicClient, http, parseUnits, createWalletClient, parseEventLogs } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { AIRTIME_ABI } from '@/lib/airtime-abi'
import { getChainConfigById } from '@/lib/chains'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const supabaseUrl = process.env.NEXT_SUPABASE_URL!
const supabaseAnonKey = process.env.NEXT_SUPABASE_ANON_KEY!
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

// Use service key if available to bypass RLS for server-side workflow
const supabase = createClient(supabaseUrl, supabaseServiceKey || supabaseAnonKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false
  }
})

const AFRICASTALKING_USERNAME = process.env.NEXT_AFRICASTALKING_USERNAME!
const AFRICASTALKING_API_KEY = process.env.NEXT_AFRICASTALKING_API_KEY!
const AFRICASTALKING_URL = process.env.NEXT_AFRICASTALKING_URL!
const TREASURY_PRIVATE_KEY = process.env.OPERATOR_PRIVATE_KEY

function normalizePrivateKey(pk?: string | null): `0x${string}` | null {
  if (!pk) return null;
  const trimmed = pk.trim().startsWith('0x') ? pk.trim() : `0x${pk.trim()}`
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    return null
  }
  return trimmed as `0x${string}`
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    console.log('Request body:', body)
    
    const { orderRef, txHash } = body

    if (!orderRef) {
      console.log('ERROR: Missing orderRef')
      return NextResponse.json({ error: 'Missing orderRef' }, { status: 400 })
    }

    if (!txHash) {
      console.log('ERROR: Missing transaction hash')
      return NextResponse.json({ error: 'Missing transaction hash' }, { status: 400 })
    }
    
    console.log('Processing order:', orderRef, 'with txHash:', txHash)

    // Get order
    console.log('Fetching order from database...')
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('*')
      .eq('order_ref', orderRef)
      .single()

    if (orderError) {
      console.log('Database error fetching order:', orderError)
      return NextResponse.json({ error: 'Order not found', details: orderError.message }, { status: 404 })
    }
    
    if (!order) {
      console.log('Order not found in database')
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }
    
    console.log('Order found:', order)

    const chainConfig = getChainConfigById(order.chain_id)
    const AIRTIME_CONTRACT_ADDRESS = chainConfig.airtimeContractAddress
    if (!AIRTIME_CONTRACT_ADDRESS) {
      console.error(`No Airtime contract configured for chain ${chainConfig.chain.id} (${chainConfig.displayName})`)
      return NextResponse.json({ error: 'Payment network temporarily unavailable' }, { status: 500 })
    }

    if (order.status !== 'pending') {
      console.log('Order status is not pending:', order.status)
      
      if (order.status === 'processing') {
        return NextResponse.json({ 
          error: 'Order is already being processed. Please wait.',
          status: 'processing'
        }, { status: 409 })
      }

      if (order.status === 'refunded') {
        return NextResponse.json({ 
          error: 'Order already refunded', 
          status: 'refunded',
          message: 'This order was previously refunded. Please create a new order to try again.',
          refundTxHash: order.refund_tx_hash
        }, { status: 400 })
      }
      
      if (order.status === 'fulfilled') {
        return NextResponse.json({ 
          error: 'Order already fulfilled', 
          status: 'fulfilled',
          message: 'Airtime has already been sent for this order.',
          txHash: order.tx_hash
        }, { status: 400 })
      }
      
      return NextResponse.json({ 
        error: 'Order not pending', 
        status: order.status,
        message: `Order status is ${order.status}. Only pending orders can be processed.`
      }, { status: 400 })
    }

    // Short-circuit if we've already attempted an airtime send for this order in the last 5 minutes
    const { data: recentTx, error: recentTxError } = await supabase
      .from('airtime_transactions')
      .select('created_at, error_message, provider_status')
      .eq('order_id', order.id)
      .order('created_at', { ascending: false })
      .limit(1)

    if (!recentTxError && recentTx?.length) {
      const createdAt = new Date(recentTx[0].created_at)
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000)
      if (createdAt > fiveMinutesAgo) {
        return NextResponse.json({
          error: 'Airtime already attempted recently. Please wait 5 minutes or create a new order if this continues.',
          status: order.status,
        }, { status: 429 })
      }
    }

    // Reject a txHash that has already been consumed by a different order.
    // Defence-in-depth on top of the per-order binding below (and a UNIQUE
    // index on orders.tx_hash, which should back this at the DB level).
    const { data: txReuse } = await supabase
      .from('orders')
      .select('id')
      .eq('tx_hash', txHash)
      .neq('id', order.id)
      .limit(1)

    if (txReuse && txReuse.length > 0) {
      return NextResponse.json(
        { error: 'This transaction has already been used for another order.' },
        { status: 409 }
      )
    }

    // The USDC amount the order required, in token units (6 decimals). The
    // on-chain payment must cover at least this. toFixed(6) avoids float
    // round-trip artifacts from the numeric column.
    const expectedAmount = parseUnits(Number(order.amount_usdc).toFixed(6), 6)

    // Verify blockchain transaction
    const publicClient = createPublicClient({
      chain: chainConfig.chain,
      transport: http()
    })

    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash as `0x${string}`,
        confirmations: 1
      })

      if (receipt.status !== 'success') {
        return NextResponse.json({ error: 'Transaction failed on blockchain' }, { status: 400 })
      }

      // Decode OrderPaid events from THIS order's contract only, then require a
      // log that actually corresponds to this order. Checking only that some
      // log came from the contract (the previous behaviour) let any unrelated
      // contract transaction pass as "payment". We now bind the payment to the
      // order by orderRef, payer and amount. The chain is already bound via
      // chainConfig (derived from order.chain_id) and the contract address.
      const orderPaidLogs = parseEventLogs({
        abi: AIRTIME_ABI,
        eventName: 'OrderPaid',
        logs: receipt.logs,
      }).filter(
        (log) => log.address.toLowerCase() === AIRTIME_CONTRACT_ADDRESS.toLowerCase()
      )

      const matchingPayment = orderPaidLogs.find((log) => {
        const args = log.args as { orderRef?: string; payer?: string; amount?: bigint }
        return (
          args.orderRef === order.order_ref &&
          typeof args.payer === 'string' &&
          args.payer.toLowerCase() === String(order.wallet_address).toLowerCase() &&
          typeof args.amount === 'bigint' &&
          args.amount >= expectedAmount
        )
      })

      if (!matchingPayment) {
        return NextResponse.json(
          { error: 'Transaction does not contain a matching payment for this order' },
          { status: 400 }
        )
      }
    } catch (verifyError) {
      console.error('Transaction verification failed:', verifyError)
      return NextResponse.json({ error: 'Could not verify transaction' }, { status: 400 })
    }

    // Save tx_hash and mark as processing BEFORE attempting airtime send (maintains audit trail)
    await supabase
      .from('orders')
      .update({ tx_hash: txHash, status: 'processing' })
      .eq('id', order.id)


    // Use order currency or default to KES
    const currency = order.currency || 'KES'
    
    console.log('Preparing airtime request...')
    const airtimePayload = {
      username: AFRICASTALKING_USERNAME,
      recipients: [
        {
          phoneNumber: order.phone_number,
          amount: `${currency} ${order.amount.toFixed(2)}`
        }
      ],
      maxNumRetry: 3,
      requestMetadata: {
        orderRef: orderRef
      }
    }
    
    console.log('Sending airtime request:', airtimePayload)

    // Send airtime
    const response = await fetch(AFRICASTALKING_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apiKey': AFRICASTALKING_API_KEY,
        'Accept': 'application/json'
      },
      body: JSON.stringify(airtimePayload)
    })
    
    console.log('AfricasTalking response status:', response.status)

    let result
    try {
      result = await response.json()
    } catch {
      const textResponse = await response.text()
      console.error('AfricasTalking returned non-JSON response:', textResponse)
      
      // Handle authentication errors specifically
      if (response.status === 401) {
        return NextResponse.json({ 
          error: 'Authentication failed with airtime provider', 
          details: textResponse.substring(0, 200)
        }, { status: 500 })
      }
      
      return NextResponse.json({ 
        error: 'Airtime service returned invalid response', 
        details: `Status: ${response.status}, Response: ${textResponse.substring(0, 200)}...`
      }, { status: 500 })
    }
    console.log('AfricasTalking response:', result)

    if (response.ok && result.responses?.[0]?.status === 'Sent') {
      // Airtime request accepted - keep order as pending until callback confirms delivery
      const requestId = result.responses[0].requestId
      console.log('Airtime request accepted, requestId:', requestId)

      // Insert airtime transaction (order stays pending)
      console.log('Inserting airtime transaction with requestId:', requestId)
      const { error: insertError } = await supabase
        .from('airtime_transactions')
        .insert({
          order_id: order.id,
          phone_number: order.phone_number,
          amount: order.amount,
          currency: currency,
          provider_request_id: requestId,
          provider_status: 'Sent'
        })
        
      if (insertError) {
        console.error('Failed to insert airtime transaction:', insertError)
      } else {
        console.log('Airtime transaction inserted successfully')
      }

      return NextResponse.json({ success: true, requestId })
    } else {
      // If we previously sent airtime successfully, do not refund on a duplicate/follow-up failure
      const { data: priorTxs } = await supabase
        .from('airtime_transactions')
        .select('provider_status')
        .eq('order_id', order.id)
        .in('provider_status', ['Sent', 'Success'])
        .limit(1)

      if (priorTxs && priorTxs.length > 0) {
        return NextResponse.json({
          error: 'Airtime already sent for this order. No refund issued.',
          status: 'fulfilled'
        }, { status: 409 })
      }

      // Failed - execute actual refund via smart contract
      const errorMessage = result.responses?.[0]?.errorMessage || result.errorMessage || 'Unknown error'
      const requestId = result.responses?.[0]?.requestId
      console.log('Airtime request failed:', errorMessage, 'requestId:', requestId)

      // Handle AT duplicate throttling explicitly without trying to refund
      if (errorMessage.toLowerCase().includes('duplicate request')) {
        await supabase
          .from('orders')
          .update({ status: 'duplicate' })
          .eq('id', order.id)
        return NextResponse.json({
          error: 'A duplicate airtime request was received within the last 5 minutes. Please wait and try again or create a new order.',
          status: 'duplicate'
        }, { status: 409 })
      }

      // Insert airtime transaction record
      console.log('Inserting failed airtime transaction with requestId:', requestId)
      const { error: insertError } = await supabase
        .from('airtime_transactions')
        .insert({
          order_id: order.id,
          phone_number: order.phone_number,
          amount: order.amount,
          currency: currency,
          provider_request_id: requestId,
          provider_status: 'Failed',
          error_message: errorMessage
        })
        
      if (insertError) {
        console.error('Failed to insert failed airtime transaction:', insertError)
      } else {
        console.log('Failed airtime transaction inserted successfully')
      }

      // Execute refund on blockchain
      try {
        const normalizedPk = normalizePrivateKey(TREASURY_PRIVATE_KEY)
        if (!normalizedPk) {
          console.error('REFUND DEBUG: Treasury private key not configured or invalid')
          await supabase
            .from('orders')
            .update({ status: 'refund_failed' })
            .eq('id', order.id)
          return NextResponse.json({ error: 'Airtime send failed. Please contact support with your order reference.' }, { status: 500 })
        }

        const account = privateKeyToAccount(normalizedPk)
        const walletClient = createWalletClient({
          account,
          chain: chainConfig.chain,
          transport: http()
        })

        // Refund only airtime cost, keep service fee
        const refundAmount = order.amount_usdc - (order.service_fee_usdc || 0)
        const amountWei = parseUnits(refundAmount.toString(), 6) // USDC has 6 decimals
        const refundTxHash = await walletClient.writeContract({
          address: AIRTIME_CONTRACT_ADDRESS,
          abi: AIRTIME_ABI,
          functionName: 'refund',
          args: [
            orderRef,
            order.wallet_address as `0x${string}`,
            amountWei
          ]
        })

        // Wait for refund transaction
        await publicClient.waitForTransactionReceipt({
          hash: refundTxHash,
          confirmations: 1
        })

        // Update order with refund status and refund tx hash
        const { error: updateError } = await supabase
          .from('orders')
          .update({ 
            status: 'refunded',
            refund_tx_hash: refundTxHash
          })
          .eq('id', order.id)
        
        if (updateError) {
          console.error('Failed to update order with refund tx hash:', updateError)
        }

        // istanbul ignore next -- unreachable: errorMessage (line 275) is
        // already resolved through its own '|| Unknown error' fallback, so
        // it can never be falsy here.
        const normalizedError = errorMessage || 'Airtime send failed';
        return NextResponse.json({ 
          error: normalizedError, 
          refundTxHash 
        }, { status: 400 })
      } catch (refundError) {
        console.error('Refund execution failed:', refundError)
        await supabase
          .from('orders')
          .update({ status: 'refund_failed' })
          .eq('id', order.id)
        
        return NextResponse.json({ 
          error: 'Airtime send failed and refund failed', 
          details: errorMessage,
          refundError: refundError instanceof Error ? refundError.message : 'Unknown refund error'
        }, { status: 500 })
      }
    }
  } catch (error) {
    console.error('Error in airtime send API:', error)
    return NextResponse.json({ 
      error: 'Failed to send airtime', 
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 })
  }
}
