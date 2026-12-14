/**
 * SECURITY regression — Issue #1: /api/airtime/send must bind a txHash to its order.
 *
 * Before the fix, verification only checked that the transaction succeeded and
 * that *some* log came from the Airtime contract address — so any mined
 * contract transaction (e.g. another user's deposit copied from Basescan) was
 * accepted as "payment" and airtime was dispensed for free, with no reuse
 * protection.
 *
 * The fix decodes the OrderPaid event and requires a log, emitted by this
 * order's contract, whose orderRef + payer match the order and whose amount
 * covers the order total; it also rejects a txHash already used by another
 * order. These tests lock that behaviour in. Everything external (Supabase,
 * the receipt, the Africa's Talking call) is mocked — no production contact,
 * no real airtime, no spend.
 */
import { NextRequest } from 'next/server';

const mockOrderSelect = jest.fn();
const mockOrderUpdate = jest.fn().mockResolvedValue({ error: null });
const mockTxReuseSelect = jest.fn().mockResolvedValue({ data: [], error: null });
const mockRecentTxSelect = jest.fn().mockResolvedValue({ data: [], error: null });
const mockPriorTxsSelect = jest.fn().mockResolvedValue({ data: [], error: null });
const mockTxInsert = jest.fn().mockResolvedValue({ error: null });

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({
    from: jest.fn((table: string) => {
      if (table === 'orders') {
        return {
          select: jest.fn().mockReturnThis(),
          eq: jest.fn().mockReturnThis(),
          neq: jest.fn().mockReturnThis(),
          limit: (...args: unknown[]) => mockTxReuseSelect(...args),
          single: (...args: unknown[]) => mockOrderSelect(...args),
          update: jest.fn(() => ({ eq: (...args: unknown[]) => mockOrderUpdate(...args) })),
        };
      }
      return {
        select: jest.fn((cols: string) => {
          if (typeof cols === 'string' && cols.includes('created_at')) {
            return {
              eq: jest.fn().mockReturnThis(),
              order: jest.fn().mockReturnThis(),
              limit: (...args: unknown[]) => mockRecentTxSelect(...args),
            };
          }
          return {
            eq: jest.fn().mockReturnThis(),
            in: jest.fn().mockReturnThis(),
            limit: (...args: unknown[]) => mockPriorTxsSelect(...args),
          };
        }),
        insert: (...args: unknown[]) => mockTxInsert(...args),
      };
    }),
  })),
}));

const mockWaitForTransactionReceipt = jest.fn();
jest.mock('viem', () => {
  const actual = jest.requireActual('viem');
  return {
    ...actual,
    createPublicClient: jest.fn(() => ({
      waitForTransactionReceipt: (...args: unknown[]) => mockWaitForTransactionReceipt(...args),
    })),
    createWalletClient: jest.fn(() => ({ writeContract: jest.fn() })),
    parseEventLogs: ({ logs }: { logs?: Array<{ args?: unknown }> }) =>
      (logs ?? []).filter((l) => l && (l as { args?: unknown }).args),
  };
});
jest.mock('viem/accounts', () => ({
  privateKeyToAccount: jest.fn((pk: string) => ({ address: '0xOperator', privateKey: pk })),
}));

const FAKE_CHAIN = { id: 8453 };
const CONTRACT_ADDRESS = '0xAirtimeContract000000000000000000000001';
jest.mock('@/lib/chains', () => ({
  getChainConfigById: () => ({
    chain: FAKE_CHAIN,
    airtimeContractAddress: CONTRACT_ADDRESS,
    displayName: 'Base',
  }),
}));

const ATTACKER_WALLET = '0xAttackerWallet0000000000000000000000001';

function attackerOrder() {
  return {
    id: 'victim-order-1',
    order_ref: 'attack01',
    phone_number: '+254743913802',
    amount: 10,
    amount_usdc: 0.13,
    service_fee_usdc: 0.05,
    status: 'pending',
    currency: 'KES',
    wallet_address: ATTACKER_WALLET,
    chain_id: 8453,
  };
}

function makeRequest(body: unknown) {
  return new NextRequest('http://localhost/api/airtime/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function receiptWith(logs: unknown[]) {
  return { status: 'success', logs };
}

// A decoded OrderPaid log for an UNRELATED order (different ref) — the shape of
// a real deposit copied off-chain that the attacker never actually made.
const UNRELATED_PAYMENT = {
  address: CONTRACT_ADDRESS,
  eventName: 'OrderPaid',
  args: { orderRef: 'someoneelse', payer: '0xSomeoneElse000000000000000000000000001', amount: 1_000000n },
};

describe('SECURITY Issue #1 — txHash is bound to the order (regression)', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = {
      ...ORIGINAL_ENV,
      NEXT_SUPABASE_URL: 'https://example.supabase.co',
      NEXT_SUPABASE_ANON_KEY: 'anon-key',
      SUPABASE_SERVICE_ROLE_KEY: 'service-key',
      NEXT_AFRICASTALKING_USERNAME: 'topizzy',
      NEXT_AFRICASTALKING_API_KEY: 'at-key',
      NEXT_AFRICASTALKING_URL: 'https://api.africastalking.com/version1/airtime/send',
      OPERATOR_PRIVATE_KEY: '0x' + '1'.repeat(64),
    };
    mockOrderSelect.mockReset();
    mockOrderUpdate.mockReset().mockResolvedValue({ error: null });
    mockTxReuseSelect.mockReset().mockResolvedValue({ data: [], error: null });
    mockRecentTxSelect.mockReset().mockResolvedValue({ data: [], error: null });
    mockPriorTxsSelect.mockReset().mockResolvedValue({ data: [], error: null });
    mockTxInsert.mockReset().mockResolvedValue({ error: null });
    mockWaitForTransactionReceipt.mockReset();
    // If the AT call is ever reached in a rejection test, this would reveal it.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ responses: [{ status: 'Sent', requestId: 'ATQid_poc' }] }),
    });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => { process.env = ORIGINAL_ENV; });

  async function loadPOST() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { POST } = require('@/app/api/airtime/send/route');
    return POST as (req: NextRequest) => Promise<Response>;
  }

  it('REJECTS an unrelated contract txHash (the old free-airtime exploit)', async () => {
    const POST = await loadPOST();
    mockOrderSelect.mockResolvedValue({ data: attackerOrder(), error: null });
    mockWaitForTransactionReceipt.mockResolvedValue(receiptWith([UNRELATED_PAYMENT]));

    const res = await POST(makeRequest({
      orderRef: 'attack01',
      txHash: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    }));
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error).toBe('Transaction does not contain a matching payment for this order');
    expect(global.fetch).not.toHaveBeenCalled(); // no airtime send attempted
  });

  it('REJECTS a txHash already consumed by another order', async () => {
    const POST = await loadPOST();
    mockOrderSelect.mockResolvedValue({ data: attackerOrder(), error: null });
    mockTxReuseSelect.mockResolvedValue({ data: [{ id: 'another-order' }], error: null });

    const res = await POST(makeRequest({
      orderRef: 'attack01',
      txHash: '0xreusedreusedreusedreusedreusedreusedreusedreusedreusedreused0001',
    }));
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toMatch(/already been used/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('ACCEPTS a genuine payment whose OrderPaid log matches ref, payer and amount', async () => {
    const POST = await loadPOST();
    mockOrderSelect.mockResolvedValue({ data: attackerOrder(), error: null });
    mockWaitForTransactionReceipt.mockResolvedValue(receiptWith([
      {
        address: CONTRACT_ADDRESS,
        eventName: 'OrderPaid',
        args: { orderRef: 'attack01', payer: ATTACKER_WALLET, amount: 130000n }, // 0.13 USDC
      },
    ]));

    const res = await POST(makeRequest({ orderRef: 'attack01', txHash: '0xgenuine' }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json).toEqual({ success: true, requestId: 'ATQid_poc' });
  });
});
