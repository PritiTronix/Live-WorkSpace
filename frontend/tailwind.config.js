/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        // Stitch Brand & Action Tokens
        "primary": "rgb(var(--rgb-primary) / <alpha-value>)",
        "primary-container": "#6848e8",
        "btn-primary": "#6040F0",
        "primary-hover": "#5639D8",
        "primary-light": "#8870F0",
        "primary-fixed": "rgb(var(--rgb-primary-fixed) / <alpha-value>)",
        "primary-fixed-dim": "#cabeff",
        "on-primary": "#ffffff",
        "on-primary-container": "#e9e2ff",
        "on-primary-fixed": "#1c0062",
        "on-primary-fixed-variant": "#471ac8",
        "inverse-primary": "#cabeff",

        // Canvas & Surfaces
        "canvas-main": "rgb(var(--rgb-canvas-main) / <alpha-value>)",
        "canvas-lavender": "rgb(var(--rgb-canvas-lavender) / <alpha-value>)",
        "surface-card": "rgb(var(--rgb-surface-card) / <alpha-value>)",
        "surface-sidebar": "rgb(var(--rgb-surface-sidebar) / <alpha-value>)",
        "surface-container-lowest": "rgb(var(--rgb-surface-container-lowest) / <alpha-value>)",
        "surface-container-low": "rgb(var(--rgb-surface-container-low) / <alpha-value>)",
        "surface-container": "rgb(var(--rgb-surface-container) / <alpha-value>)",
        "surface-container-high": "rgb(var(--rgb-surface-container-high) / <alpha-value>)",
        "surface-container-highest": "rgb(var(--rgb-surface-container-highest) / <alpha-value>)",
        "border-subtle": "rgb(var(--rgb-border-subtle) / <alpha-value>)",
        "surface-dim": "rgb(var(--rgb-surface-dim) / <alpha-value>)",
        "surface-bright": "rgb(var(--rgb-surface-bright) / <alpha-value>)",
        "surface-tint": "#603edf",
        "inverse-surface": "#2e2f41",
        "inverse-on-surface": "#f1efff",

        // Typography
        "text-primary": "rgb(var(--rgb-text-primary) / <alpha-value>)",
        "text-secondary": "rgb(var(--rgb-text-secondary) / <alpha-value>)",
        "text-muted": "rgb(var(--rgb-text-muted) / <alpha-value>)",
        "on-surface": "rgb(var(--rgb-on-surface) / <alpha-value>)",
        "on-surface-variant": "rgb(var(--rgb-on-surface-variant) / <alpha-value>)",
        "on-background": "rgb(var(--rgb-on-background) / <alpha-value>)",

        // Ticket Severity
        "severity-blocker": "#F55354",
        "severity-critical": "#F8A040",
        "severity-major": "#F8C048",

        // Ticket Workflow Status
        "status-open": "#3888F8",
        "status-wip": "#6848E8",
        "status-on-hold": "#F8A040",
        "status-resolved": "#28C078",
        "status-closed": "#9C9CA9",

        // Feedback / Error
        "error": "#ba1a1a",
        "error-container": "#ffdad6",
        "on-error": "#ffffff",
        "on-error-container": "#93000a",

        // Secondary / Tertiary
        "secondary": "#5f5887",
        "secondary-container": "#d1c8fe",
        "on-secondary": "#ffffff",
        "on-secondary-container": "#595280",
        "tertiary": "#7f3b00",
        "tertiary-container": "#a44e00",
        "on-tertiary": "#ffffff",
        "on-tertiary-container": "#ffdfcd",
        "outline": "#797586",
        "outline-variant": "#c9c4d8",
      },
      fontFamily: {
        headline: ["'Plus Jakarta Sans'", "sans-serif"],
        body: ["Inter", "sans-serif"],
        sans: ["Inter", "sans-serif"],
        mono: ["monospace"],
      },
      spacing: {
        "space-xs": "0.25rem",
        "space-sm": "0.5rem",
        "space-md": "1rem",
        "space-lg": "1.5rem",
        "space-xl": "2rem",
        "space-2xl": "3rem",
        "gutter": "1.5rem",
        "gutter-sm": "1rem",
      },
      borderRadius: {
        "DEFAULT": "0.25rem",
        "sm": "0.25rem",
        "md": "0.375rem",
        "lg": "0.5rem",
        "xl": "0.75rem",
        "2xl": "1rem",
        "full": "9999px",
      },
      fontSize: {
        "label-sm": ["11px", { lineHeight: "14px", letterSpacing: "0.02em", fontWeight: "600" }],
        "body-sm": ["12px", { lineHeight: "16px", fontWeight: "400" }],
        "label-md": ["12px", { lineHeight: "16px", letterSpacing: "0.01em", fontWeight: "600" }],
        "body-md": ["14px", { lineHeight: "20px", fontWeight: "400" }],
        "label-lg": ["14px", { lineHeight: "20px", fontWeight: "600" }],
        "headline-sm": ["16px", { lineHeight: "24px", fontWeight: "600" }],
        "body-lg": ["16px", { lineHeight: "24px", fontWeight: "400" }],
        "headline-md": ["20px", { lineHeight: "28px", letterSpacing: "-0.01em", fontWeight: "600" }],
        "headline-lg": ["24px", { lineHeight: "32px", letterSpacing: "-0.015em", fontWeight: "700" }],
        "headline-xl": ["32px", { lineHeight: "40px", letterSpacing: "-0.02em", fontWeight: "700" }],
      },
    },
  },
  plugins: [],
}
