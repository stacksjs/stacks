declare module '*.yml' {
  const value: { messenger: Record<string, string> }
  export default value
}

declare module '*.css' {
  const value: string
  export default value
}
