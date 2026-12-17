/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./src/**/*.{html,ts}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Niradei', 'CustomFont', 'Kantumruy Pro', 'Inter', 'sans-serif'],
        mono: ['Niradei', 'CustomFont', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
        serif: ['Niradei', 'CustomFont', 'Georgia', 'serif'],
      },
      colors: {
        'brand': {
          'idg': '#3db5e6',
          'cyan': '#3db5e6',
          'navy': '#13284c',
          'orange': '#f98e2b',
          'green': '#76bd22',
          'red': '#ff4539',
          'yellow': '#ffc600',
          'purple': '#b981d1',
          'pink': '#fa7fb6',
          'brown': '#c78c67',
          'grey': '#f2f2f2'
        },
        // Official IDG Cyan (#3db5e6 - Pantone 298 C) as Primary Brand Scale
        blue: {
          50: '#eef9fe',
          100: '#d8f0fd',
          200: '#b9e5fb',
          300: '#88d4f8',
          400: '#56c2f0',
          500: '#3db5e6',
          600: '#3db5e6',
          700: '#2696cc',
          800: '#1c75a6',
          900: '#13284c',
          950: '#0c1b36'
        },
        indigo: {
          50: '#eef9fe',
          100: '#d8f0fd',
          200: '#b9e5fb',
          300: '#88d4f8',
          400: '#56c2f0',
          500: '#3db5e6',
          600: '#3db5e6',
          700: '#2696cc',
          800: '#1c75a6',
          900: '#13284c',
          950: '#0c1b36'
        },
        sky: {
          50: '#eef9fe',
          100: '#d8f0fd',
          200: '#b9e5fb',
          300: '#88d4f8',
          400: '#56c2f0',
          500: '#3db5e6',
          600: '#2696cc',
          700: '#1c75a6',
          800: '#175d85',
          900: '#13284c',
          950: '#0c1b36'
        },
        // Official CADT Green (#76bd22 - Pantone 368 C)
        green: {
          50: '#f3fae9',
          100: '#e2f4cc',
          200: '#c7ea9f',
          300: '#a4db69',
          400: '#87cb3e',
          500: '#76bd22',
          600: '#629f1b',
          700: '#4b7a16',
          800: '#3c6115',
          900: '#325115',
          950: '#192d07'
        },
        emerald: {
          50: '#f3fae9',
          100: '#e2f4cc',
          200: '#c7ea9f',
          300: '#a4db69',
          400: '#87cb3e',
          500: '#76bd22',
          600: '#629f1b',
          700: '#4b7a16',
          800: '#3c6115',
          900: '#325115',
          950: '#192d07'
        },
        // Official CADT Orange (#f98e2b - Pantone 715 C)
        orange: {
          50: '#fff6ec',
          100: '#ffebd3',
          200: '#ffd3a5',
          300: '#ffb36c',
          400: '#fc9b45',
          500: '#f98e2b',
          600: '#e07213',
          700: '#ba560f',
          800: '#944413',
          900: '#783913',
          950: '#411b07'
        },
        // Official CADT Yellow (#ffc600 - Pantone 7548 C)
        yellow: {
          50: '#fffbeb',
          100: '#fff3c4',
          200: '#ffe588',
          300: '#ffd54a',
          400: '#ffc600',
          500: '#eab300',
          600: '#c48f00',
          700: '#996b00',
          800: '#7a5505',
          900: '#634508',
          950: '#3b2602'
        },
        amber: {
          50: '#fffbeb',
          100: '#fff3c4',
          200: '#ffe588',
          300: '#ffd54a',
          400: '#ffc600',
          500: '#eab300',
          600: '#c48f00',
          700: '#996b00',
          800: '#7a5505',
          900: '#634508',
          950: '#3b2602'
        },
        // Official CADT Warm Red (#ff4539 - Pantone Warm Red C)
        red: {
          50: '#fff2f1',
          100: '#ffe1df',
          200: '#ffc7c3',
          300: '#ffa099',
          400: '#ff6c62',
          500: '#ff4539',
          600: '#e62e22',
          700: '#c22015',
          800: '#a01d15',
          900: '#841e18',
          950: '#480b07'
        },
        rose: {
          50: '#fff2f1',
          100: '#ffe1df',
          200: '#ffc7c3',
          300: '#ffa099',
          400: '#ff6c62',
          500: '#ff4539',
          600: '#e62e22',
          700: '#c22015',
          800: '#a01d15',
          900: '#841e18',
          950: '#480b07'
        },
        // Official CADT Purple (#b981d1 - Pantone 528 C)
        purple: {
          50: '#faf4fc',
          100: '#f3e6f9',
          200: '#e8cff3',
          300: '#d6ace9',
          400: '#c592dc',
          500: '#b981d1',
          600: '#9a5eb5',
          700: '#7f4798',
          800: '#683b7c',
          900: '#563266',
          950: '#361942'
        },
        violet: {
          50: '#faf4fc',
          100: '#f3e6f9',
          200: '#e8cff3',
          300: '#d6ace9',
          400: '#c592dc',
          500: '#b981d1',
          600: '#9a5eb5',
          700: '#7f4798',
          800: '#683b7c',
          900: '#563266',
          950: '#361942'
        },
        // Official CADT Pink (#fa7fb6 - Pantone 211 C)
        pink: {
          50: '#fef3f8',
          100: '#fde6f1',
          200: '#fccce3',
          300: '#fba3cc',
          400: '#fa7fb6',
          500: '#ec589a',
          600: '#d43a7e',
          700: '#b22a66',
          800: '#922555',
          900: '#782248',
          950: '#490e28'
        },
        // CADT Neutral Greys + Navy Dark Ink
        slate: {
          50: '#f8fafb',
          100: '#f2f2f2',
          200: '#e6e6e6',
          300: '#cccccc',
          400: '#999999',
          500: '#808080',
          600: '#666666',
          700: '#4d4d4d',
          800: '#273a5a',
          900: '#13284c',
          950: '#0c1b36'
        },
        'brand-dark': '#13284c'
      },
      borderRadius: {
        'none': '0',
        'sm': '0',
        'DEFAULT': '0',
        'md': '0',
        'lg': '0',
        'xl': '0',
        '2xl': '0',
        '3xl': '0',
        'full': '9999px',
      }
    },
  },
  plugins: [],
}
