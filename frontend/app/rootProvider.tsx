"use client";
import { ReactNode, useMemo } from "react";
import { http, cookieStorage, createConfig, createStorage, WagmiProvider } from "wagmi";
import { base } from "wagmi/chains";
import { coinbaseWallet, injected, walletConnect } from "wagmi/connectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { OnchainKitProvider } from "@coinbase/onchainkit";
import "@coinbase/onchainkit/styles.css";

const queryClient = new QueryClient();

export function RootProvider({ children }: { children: ReactNode }) {
  const wagmiConfig = useMemo(() =>
    createConfig({
      chains: [base],
      connectors: [
        coinbaseWallet({
          appName: "Topizzy",
          preference: "all",
        }),
        walletConnect({
          projectId: process.env.NEXT_PUBLIC_WC_PROJECT_ID ?? "",
          metadata: {
            name: "Topizzy",
            description: "Buy airtime with USDC on Base",
            url: "https://topizzy.xyz",
            icons: ["https://topizzy.xyz/topizzy_logo.png"],
          },
        }),
        injected(),
      ],
      storage: createStorage({ storage: cookieStorage }),
      ssr: true,
      transports: {
        [base.id]: process.env.NEXT_PUBLIC_ONCHAINKIT_API_KEY
          ? http(`https://api.developer.coinbase.com/rpc/v1/base/${process.env.NEXT_PUBLIC_ONCHAINKIT_API_KEY}`)
          : http(),
      },
    }),
  []);

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <OnchainKitProvider
          apiKey={process.env.NEXT_PUBLIC_ONCHAINKIT_API_KEY}
          chain={base}
          config={{
            appearance: {
              mode: "auto",
            },
            wallet: {
              display: "modal",
              preference: "all",
            },
          }}
          miniKit={{
            enabled: true,
            autoConnect: true,
            notificationProxyUrl: undefined,
          }}
        >
          {children}
        </OnchainKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
