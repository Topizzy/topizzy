import { NextRequest, NextResponse } from 'next/server';
import { nanoid } from 'nanoid';
import { createClient } from '@supabase/supabase-js';
import { fetchLiveUsdcPrice } from '@/lib/prices';
import { getChainConfigById, DEFAULT_CHAIN_KEY, CHAINS } from '@/lib/chains';

const supabaseUrl = process.env.NEXT_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_SUPABASE_ANON_KEY!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SERVICE_FEE = parseFloat(process.env.SERVICE_FEE || '0.05'); // Default 0.05 USDC
// A stored rate older than this is not trusted for charging: the order is
// re-priced from Coinbase instead. /api/prices refreshes the row at most every
// 15s while anyone has the page open (the page polls every 30s), so an older
// row means the price writer is failing.
const PRICE_MAX_AGE_MS = Number(process.env.PRICE_MAX_AGE_SECONDS || '300') * 1000;

// Create a Supabase client with the service key
const supabase = createClient(supabaseUrl, supabaseServiceKey || supabaseAnonKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false
  }
});

export async function POST(request: NextRequest) {
  try {
    const { phoneNumber, amountKes, walletAddress, chainId } = await request.json();

    if (!phoneNumber || !amountKes || !walletAddress) {
      return NextResponse.json(
        { error: 'Missing phoneNumber, amountKes, or walletAddress' },
        { status: 400 }
      );
    }

    // Which chain the user intends to pay on. Falls back to Base for older
    // clients that don't send chainId yet.
    const chainConfig = chainId ? getChainConfigById(Number(chainId)) : CHAINS[DEFAULT_CHAIN_KEY];

    // Determine country code from phone number (remove + prefix)
    const phoneWithoutPlus = phoneNumber.startsWith('+') ? phoneNumber.substring(1) : phoneNumber;
    const dialingCodes = ["254", "255", "256", "250", "27"]; // KE, TZ, UG, RW, ZA
    const countryCode = dialingCodes.find((code) => phoneWithoutPlus.startsWith(code)) || "254";

    // Currency mapping
    const currencyMap: { [key: string]: string } = {
      "254": "KES",
      "255": "TZS",
      "256": "UGX",
      "250": "RWF",
      "27": "ZAR",
    };

    // istanbul ignore next -- unreachable: countryCode (line 37) can only be
    // one of dialingCodes or its own "254" fallback, and both sets are exactly
    // currencyMap's keys, so this fallback can never actually trigger.
    const currency = currencyMap[countryCode] || "KES";

    // Amount restrictions mapping
    const amountRestrictions: { [key: string]: { lower: number; upper: number } } = {
      "254": { lower: 5, upper: 5000 }, // Kenya
      "256": { lower: 50, upper: 200000 }, // Uganda
      "255": { lower: 500, upper: 200000 }, // Tanzania
      "250": { lower: 100, upper: 40000 }, // Rwanda
      "27": { lower: 5, upper: 65 }, // South Africa
    };

    // istanbul ignore next -- unreachable: same reasoning as the currency
    // fallback above — countryCode is always a key of amountRestrictions.
    const restrictions = amountRestrictions[countryCode] || amountRestrictions["254"];

    if (amountKes < restrictions.lower || amountKes > restrictions.upper) {
      return NextResponse.json(
        { error: `Amount must be between ${restrictions.lower} and ${restrictions.upper} ${currency}` },
        { status: 400 }
      );
    }

    // Get latest price
    const { data: priceData, error: priceError } = await supabase
      .from('prices')
      .select('price, updated_at')
      .eq('token', 'USDC')
      .eq('currency', currency)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    // Use the stored rate only while it is fresh; otherwise (stale, missing,
    // or unreadable e.g. under RLS) re-price from the live Coinbase rate.
    // Problems are logged server-side, never shown to the user, unless no
    // rate at all can be obtained.
    const storedPrice: number | null = !priceError && priceData ? priceData.price : null;
    const updatedAt: string | undefined = priceData?.updated_at;
    const priceAgeMs = Date.now() - new Date(updatedAt ?? NaN).getTime();
    let price: number | null = storedPrice;

    if (storedPrice === null || !(priceAgeMs <= PRICE_MAX_AGE_MS)) {
      const reason =
        storedPrice === null
          ? `DB price unavailable (${priceError?.message ?? 'no row'})`
          : `DB price stale (updated ${updatedAt ?? 'never'})`;
      const livePrice = await fetchLiveUsdcPrice(currency);
      if (livePrice !== null) {
        console.warn(`USDC/${currency} ${reason}; using live rate ${livePrice}`);
        price = livePrice;
        const { error: upsertError } = await supabase
          .from('prices')
          .upsert(
            { token: 'USDC', currency, price, updated_at: new Date().toISOString() },
            { onConflict: 'token,currency' }
          );
        if (upsertError) {
          console.error(`Failed to persist USDC/${currency} price:`, upsertError.message);
        }
      } else {
        console.error(`USDC/${currency} ${reason} and live rate unavailable; stored price: ${storedPrice}`);
      }
    }

    if (price === null) {
      return NextResponse.json(
        { error: 'Failed to get latest price' },
        { status: 500 }
      );
    }

    const airtimeUsdc = amountKes / price;
    const serviceFeeUsdc = SERVICE_FEE;
    const totalUsdc = airtimeUsdc + serviceFeeUsdc;

    // Generate order_ref
    const orderRef = nanoid(8);

    // Insert order using the Supabase client with service key (bypasses RLS)
    const { data: orderData, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_ref: orderRef,
        phone_number: phoneNumber,
        product_type: 'airtime',
        amount: amountKes,
        amount_usdc: totalUsdc,
        service_fee_usdc: serviceFeeUsdc,
        status: 'pending',
        wallet_address: walletAddress,
        currency: currency,
        chain_id: chainConfig.chain.id
      })
      .select()
      .single();

    if (orderError) {
      console.error('Error inserting order:', orderError);
      return NextResponse.json(
        { error: 'Failed to create order' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      orderRef,
      amountKes,
      amountUsdc: totalUsdc,
      airtimeUsdc,
      serviceFeeUsdc,
      price,
      orderId: orderData.id,
      currency,
      chainId: chainConfig.chain.id
    });
  } catch (error) {
    console.error('Error creating order:', error);
    return NextResponse.json(
      { error: 'Failed to create order' },
      { status: 500 }
    );
  }
}
