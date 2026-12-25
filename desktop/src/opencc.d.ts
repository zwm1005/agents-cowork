declare module 'opencc-js/cn2t' {
  export function Converter(parameters: { from: 'cn'; to: 'tw' }): (input: string) => string
}
