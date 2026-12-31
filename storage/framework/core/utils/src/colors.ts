/**
 * Terminal colors and formatting (kolorist replacement)
 *
 * Lightweight terminal color library with zero dependencies
 */

const isColorSupported = !process.env.NO_COLOR && (process.env.FORCE_COLOR || process.stdout?.isTTY)

const colors = {
  // Reset
  reset: isColorSupported ? '\x1B[0m' : '',

  // Text colors
  black: isColorSupported ? '\x1B[30m' : '',
  red: isColorSupported ? '\x1B[31m' : '',
  green: isColorSupported ? '\x1B[32m' : '',
  yellow: isColorSupported ? '\x1B[33m' : '',
  blue: isColorSupported ? '\x1B[34m' : '',
  magenta: isColorSupported ? '\x1B[35m' : '',
  cyan: isColorSupported ? '\x1B[36m' : '',
  white: isColorSupported ? '\x1B[37m' : '',
  gray: isColorSupported ? '\x1B[90m' : '',
  grey: isColorSupported ? '\x1B[90m' : '',

  // Bright text colors
  lightRed: isColorSupported ? '\x1B[91m' : '',
  lightGreen: isColorSupported ? '\x1B[92m' : '',
  lightYellow: isColorSupported ? '\x1B[93m' : '',
  lightBlue: isColorSupported ? '\x1B[94m' : '',
  lightMagenta: isColorSupported ? '\x1B[95m' : '',
  lightCyan: isColorSupported ? '\x1B[96m' : '',
  lightGray: isColorSupported ? '\x1B[37m' : '',
  lightGrey: isColorSupported ? '\x1B[37m' : '',

  // Background colors
  bgBlack: isColorSupported ? '\x1B[40m' : '',
  bgRed: isColorSupported ? '\x1B[41m' : '',
  bgGreen: isColorSupported ? '\x1B[42m' : '',
  bgYellow: isColorSupported ? '\x1B[43m' : '',
  bgBlue: isColorSupported ? '\x1B[44m' : '',
  bgMagenta: isColorSupported ? '\x1B[45m' : '',
  bgCyan: isColorSupported ? '\x1B[46m' : '',
  bgWhite: isColorSupported ? '\x1B[47m' : '',

  // Bright background colors
  bgLightRed: isColorSupported ? '\x1B[101m' : '',
  bgLightGreen: isColorSupported ? '\x1B[102m' : '',
  bgLightYellow: isColorSupported ? '\x1B[103m' : '',
  bgLightBlue: isColorSupported ? '\x1B[104m' : '',
  bgLightMagenta: isColorSupported ? '\x1B[105m' : '',
  bgLightCyan: isColorSupported ? '\x1B[106m' : '',

  // Text formatting
  bold: isColorSupported ? '\x1B[1m' : '',
  dim: isColorSupported ? '\x1B[2m' : '',
  italic: isColorSupported ? '\x1B[3m' : '',
  underline: isColorSupported ? '\x1B[4m' : '',
  inverse: isColorSupported ? '\x1B[7m' : '',
  hidden: isColorSupported ? '\x1B[8m' : '',
  strikethrough: isColorSupported ? '\x1B[9m' : '',
}

export type ColorFn = (_text: string | number) => string

function createColorFn(code: string, endCode: string = colors.reset): ColorFn {
  return (text: string | number): string => {
    if (!isColorSupported) return String(text)

    return `${code}${text}${endCode}`
  }
}

// Color functions
export const black: ColorFn = createColorFn(colors.black)
export const red: ColorFn = createColorFn(colors.red)
export const green: ColorFn = createColorFn(colors.green)
export const yellow: ColorFn = createColorFn(colors.yellow)
export const blue: ColorFn = createColorFn(colors.blue)
export const magenta: ColorFn = createColorFn(colors.magenta)
export const cyan: ColorFn = createColorFn(colors.cyan)
export const white: ColorFn = createColorFn(colors.white)
export const gray: ColorFn = createColorFn(colors.gray)
export const grey: ColorFn = gray

// Bright colors
export const lightRed: ColorFn = createColorFn(colors.lightRed)
export const lightGreen: ColorFn = createColorFn(colors.lightGreen)
export const lightYellow: ColorFn = createColorFn(colors.lightYellow)
export const lightBlue: ColorFn = createColorFn(colors.lightBlue)
export const lightMagenta: ColorFn = createColorFn(colors.lightMagenta)
export const lightCyan: ColorFn = createColorFn(colors.lightCyan)
export const lightGray: ColorFn = createColorFn(colors.lightGray)
export const lightGrey: ColorFn = lightGray

// Background colors
export const bgBlack: ColorFn = createColorFn(colors.bgBlack)
export const bgRed: ColorFn = createColorFn(colors.bgRed)
export const bgGreen: ColorFn = createColorFn(colors.bgGreen)
export const bgYellow: ColorFn = createColorFn(colors.bgYellow)
export const bgBlue: ColorFn = createColorFn(colors.bgBlue)
export const bgMagenta: ColorFn = createColorFn(colors.bgMagenta)
export const bgCyan: ColorFn = createColorFn(colors.bgCyan)
export const bgWhite: ColorFn = createColorFn(colors.bgWhite)

// Bright background colors
export const bgLightRed: ColorFn = createColorFn(colors.bgLightRed)
export const bgLightGreen: ColorFn = createColorFn(colors.bgLightGreen)
export const bgLightYellow: ColorFn = createColorFn(colors.bgLightYellow)
export const bgLightBlue: ColorFn = createColorFn(colors.bgLightBlue)
export const bgLightMagenta: ColorFn = createColorFn(colors.bgLightMagenta)
export const bgLightCyan: ColorFn = createColorFn(colors.bgLightCyan)

// Text formatting
export const bold: ColorFn = createColorFn(colors.bold)
export const dim: ColorFn = createColorFn(colors.dim)
export const italic: ColorFn = createColorFn(colors.italic)
export const underline: ColorFn = createColorFn(colors.underline)
export const inverse: ColorFn = createColorFn(colors.inverse)
export const hidden: ColorFn = createColorFn(colors.hidden)
export const strikethrough: ColorFn = createColorFn(colors.strikethrough)

// Reset
export const reset: ColorFn = createColorFn(colors.reset, '')

// Strip colors from text
export function stripColors(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1B\[\d+m/g, '')
}

// Check if colors are supported
export function supportsColor(): boolean {
  return !!isColorSupported
}

export interface TerminalColors {
  black: ColorFn
  red: ColorFn
  green: ColorFn
  yellow: ColorFn
  blue: ColorFn
  magenta: ColorFn
  cyan: ColorFn
  white: ColorFn
  gray: ColorFn
  grey: ColorFn
  lightRed: ColorFn
  lightGreen: ColorFn
  lightYellow: ColorFn
  lightBlue: ColorFn
  lightMagenta: ColorFn
  lightCyan: ColorFn
  lightGray: ColorFn
  lightGrey: ColorFn
  bgBlack: ColorFn
  bgRed: ColorFn
  bgGreen: ColorFn
  bgYellow: ColorFn
  bgBlue: ColorFn
  bgMagenta: ColorFn
  bgCyan: ColorFn
  bgWhite: ColorFn
  bgLightRed: ColorFn
  bgLightGreen: ColorFn
  bgLightYellow: ColorFn
  bgLightBlue: ColorFn
  bgLightMagenta: ColorFn
  bgLightCyan: ColorFn
  bold: ColorFn
  dim: ColorFn
  italic: ColorFn
  underline: ColorFn
  inverse: ColorFn
  hidden: ColorFn
  strikethrough: ColorFn
  reset: ColorFn
  stripColors: typeof stripColors
  supportsColor: typeof supportsColor
}

// Default export
const terminalColors: TerminalColors = {
  black,
  red,
  green,
  yellow,
  blue,
  magenta,
  cyan,
  white,
  gray,
  grey,
  lightRed,
  lightGreen,
  lightYellow,
  lightBlue,
  lightMagenta,
  lightCyan,
  lightGray,
  lightGrey,
  bgBlack,
  bgRed,
  bgGreen,
  bgYellow,
  bgBlue,
  bgMagenta,
  bgCyan,
  bgWhite,
  bgLightRed,
  bgLightGreen,
  bgLightYellow,
  bgLightBlue,
  bgLightMagenta,
  bgLightCyan,
  bold,
  dim,
  italic,
  underline,
  inverse,
  hidden,
  strikethrough,
  reset,
  stripColors,
  supportsColor,
}

export default terminalColors
