import type { Metadata, Viewport } from "next";
import { Playfair_Display, Inter } from "next/font/google";
import Script from "next/script";
import { PreferencesProvider } from "@/lib/preferences";
import { AuthProvider } from "@/lib/auth";
import ServiceWorkerRegistrar from "@/components/ServiceWorkerRegistrar";
import MotionProvider from "@/components/MotionProvider";
import { LANDING } from "@/lib/landing";
import { ENTRY_HINT_SCRIPT } from "@/lib/entry-hint";
import "./globals.css";

const playfair = Playfair_Display({
  variable: "--font-playfair",
  subsets: ["latin"],
  display: "swap",
});

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL("https://www.my-tsundoku.app"),
  title: "My Tsundoku",
  description: LANDING.fr.metaDescription,
  alternates: {
    canonical: "/",
    languages: { fr: "/", en: "/en", "x-default": "/" },
  },
  icons: {
    apple: "/icons/apple-touch-icon.png",
  },
  openGraph: {
    title: "My Tsundoku",
    description: LANDING.fr.metaDescription,
    url: "https://www.my-tsundoku.app",
    images: [
      {
        url: "/og-image.png",
        width: 1200,
        height: 630,
      },
    ],
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // No maximumScale: capping zoom at 1 blocks pinch-zoom (WCAG 1.4.4).
  // viewportFit "cover" is what makes env(safe-area-inset-*) resolve to real
  // values, which the bottom-pinned add button depends on.
  viewportFit: "cover",
  themeColor: "#2D4A3E",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="fr" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: ENTRY_HINT_SCRIPT }} />
      </head>
      <body
        className={`${playfair.variable} ${inter.variable} font-sans antialiased bg-paper text-ink`}
      >
        <PreferencesProvider>
          <AuthProvider>
            <MotionProvider>
              <ServiceWorkerRegistrar />
              {children}
            </MotionProvider>
          </AuthProvider>
        </PreferencesProvider>
        <Script
          defer
          src="https://s.revah.paris/u.js"
          data-website-id="006ac5d2-2340-42b1-9cbc-b63d353943fa"
          data-domains="www.my-tsundoku.app"
          data-exclude-search="true"
          data-exclude-hash="true"
          strategy="afterInteractive"
        />
      </body>
    </html>
  );
}
