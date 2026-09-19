import { createConfig, createStorage, cookieStorage, http } from 'wagmi';
import { coinbaseWallet, walletConnect } from 'wagmi/connectors';
import { base } from 'wagmi/chains';
import { arc } from './chains';

/**
 * Own wagmi config so we can add Arc alongside Base — OnchainKit's built-in
 * default config only knows about Base/Base Sepolia and has no override point
 * for extra chains. OnchainKitProvider detects and reuses this config when it's
 * supplied by an ancestor WagmiProvider (see app/rootProvider.tsx), so the rest
 * of OnchainKit/MiniKit behavior is unaffected.
 */
export function createAppWagmiConfig(apiKey?: string, walletConnectProjectId?: string) {
  return createConfig({
    chains: [base, arc],
    connectors: [
      coinbaseWallet({
        appName: 'Topizzy',
        preference: 'all',
      }),
      // WalletConnect lets wallets that aren't in OnchainKit's built-in list
      // (Binance Web3 Wallet, Trust, and others) connect by QR code. Only
      // registered when a project ID is configured, since the connector
      // cannot initialise without one.
      ...(walletConnectProjectId
        ? [
            walletConnect({
              projectId: walletConnectProjectId,
              metadata: {
                name: 'Topizzy',
                description: 'Buy airtime with USDC',
                url: 'https://www.topizzy.xyz',
                icons: ['https://www.topizzy.xyz/topizzy_logo.png'],
              },
            }),
          ]
        : []),
    ],
    storage: createStorage({ storage: cookieStorage }),
    ssr: true,
    transports: {
      [base.id]: apiKey ? http(`https://api.developer.coinbase.com/rpc/v1/base/${apiKey}`) : http(),
      [arc.id]: http(),
    },
  });
}
