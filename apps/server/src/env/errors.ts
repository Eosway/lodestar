/**
 * 环境配置错误。抛出而不是退出：退出码与文案由启动边界（`main.ts`）统一决定，
 * 这样装配期可以在测试里注入 env、断言报错，而不必杀掉进程。
 */
export class EnvError extends Error {
  readonly fields?: Record<string, unknown>

  constructor(message: string, fields?: Record<string, unknown>) {
    super(message)
    this.name = 'EnvError'
    this.fields = fields
  }
}
