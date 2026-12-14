// coinbaseWallet transitively pulls in several wallet SDKs (Gemini, etc.)
// shipped as ESM-only builds with no CJS fallback — irrelevant to what this
// test verifies (that createAppWagmiConfig wires the right chains/transports),
// so stub it out rather than transforming that whole dependency tree.
const mockWalletConnect = jest.fn((_opts: unknown) => () => ({ id: 'walletConnect' }));
jest.mock('wagmi/connectors', () => ({
  coinbaseWallet: jest.fn(() => () => ({ id: 'coinbaseWallet' })),
  walletConnect: (opts: unknown) => mockWalletConnect(opts),
}));

import { createAppWagmiConfig } from '@/lib/wagmi-config';
import { base } from 'wagmi/chains';
import { arc } from '@/lib/chains';

describe('createAppWagmiConfig', () => {
  it('configures both base and arc chains', () => {
    const config = createAppWagmiConfig();
    expect(config.chains.map((c) => c.id)).toEqual(expect.arrayContaining([base.id, arc.id]));
  });

  it('registers only Coinbase Wallet when no WalletConnect project ID is given', () => {
    mockWalletConnect.mockClear();
    const config = createAppWagmiConfig();
    expect(config.connectors).toHaveLength(1);
    expect(mockWalletConnect).not.toHaveBeenCalled();
  });

  it('adds WalletConnect, with the Topizzy metadata, when a project ID is given', () => {
    mockWalletConnect.mockClear();
    const config = createAppWagmiConfig(undefined, 'wc-project-id');
    expect(config.connectors).toHaveLength(2);
    expect(mockWalletConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'wc-project-id',
        metadata: expect.objectContaining({ name: 'Topizzy', url: 'https://www.topizzy.xyz' }),
      })
    );
  });

  it('works without an OnchainKit API key', () => {
    expect(() => createAppWagmiConfig()).not.toThrow();
    expect(() => createAppWagmiConfig(undefined)).not.toThrow();
  });

  it('works with an OnchainKit API key (routes Base transport through the Coinbase RPC)', () => {
    expect(() => createAppWagmiConfig('test-api-key')).not.toThrow();
  });
});
