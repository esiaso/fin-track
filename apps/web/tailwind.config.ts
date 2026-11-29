import type { Config } from 'tailwindcss';

// Design tokens for the FinTrack admin shell, from the SynergyOne brand sheet (Fin Magenta, Corporate Navy, Suite Blue;
// Montserrat for headings, Inter for the UI). All fonts and assets are bundled locally.
const config: Config = {
  darkMode: 'class',
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-inter)', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Arial', 'sans-serif'],
        display: ['var(--font-montserrat)', 'var(--font-inter)', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      colors: {
        primary: { DEFAULT: '#BE185D', soft: 'rgba(190,24,93,0.08)', light: '#F472B6' },
        navy: { DEFAULT: '#16345B', 2: '#0F2747' },
        suite: { DEFAULT: '#0B65B9', soft: 'rgba(11,101,185,0.08)' },
        dark: { DEFAULT: '#111928', 2: '#1F2A37', 3: '#374151', 4: '#4B5563', 5: '#6B7280', 6: '#9CA3AF' },
        gray: { 1: '#F9FAFB', 2: '#F3F4F6', 3: '#E5E7EB', 4: '#D1D5DB' },
        stroke: { DEFAULT: '#E6EBF1', dark: '#27303E' },
        canvas: { DEFAULT: '#F7F9FC', dark: '#020D1A' },
        surface: { dark: '#122031' },
        green: { DEFAULT: '#22AD5C', soft: 'rgba(34,173,92,0.08)' },
        red: { DEFAULT: '#F23030', soft: 'rgba(242,48,48,0.08)' },
        amber: { DEFAULT: '#F59E0B', soft: 'rgba(245,158,11,0.1)' },
        blue: { DEFAULT: '#3C50E0', soft: 'rgba(60,80,224,0.08)' },
      },
      boxShadow: {
        card: '0px 1px 2px 0px rgba(84, 87, 118, 0.12)',
        float: '0px 8px 13px -3px rgba(0, 0, 0, 0.07)',
      },
      borderRadius: { card: '10px' },
    },
  },
  plugins: [],
};
export default config;
