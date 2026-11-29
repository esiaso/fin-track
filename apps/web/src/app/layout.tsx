import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { Providers } from './providers';

// Brand typefaces, bundled with the app (SIL Open Font License; see ./fonts).
const inter = localFont({ src: './fonts/inter-latin-wght.woff2', variable: '--font-inter', weight: '100 900', display: 'swap' });
const montserrat = localFont({ src: './fonts/montserrat-latin-wght.woff2', variable: '--font-montserrat', weight: '100 900', display: 'swap' });

export const metadata: Metadata = {
  title: { default: 'FinTrack', template: '%s · FinTrack' },
  description: 'FinTrack: financial management and transactions system of the SynergyOne Application Suite.',
};

// Applies the saved theme before paint (inline, no external resources).
const themeScript = `try{var t=localStorage.getItem('fintrack.theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${montserrat.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
