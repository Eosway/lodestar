export function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量：${name}`)
    process.exit(1)
  }
  return value
}

export function optionalNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (!raw) return undefined

  const value = Number(raw)
  if (!Number.isFinite(value)) {
    console.error(`环境变量 ${name} 不是数字：${raw}`)
    process.exit(1)
  }
  return value
}
