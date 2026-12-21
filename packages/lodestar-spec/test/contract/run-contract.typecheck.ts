/**
 * W1a 公开面负向类型探针（仅由 tsc 编译，不被 vitest 收集）。
 *
 * 每行 `@ts-expect-error` 都是「这个名字不得从 spec 公开面导出」的断言：
 * 一旦它被定义并导出，import 类型会成功解析，`@ts-expect-error` 变成未使用指令，tsc 报 TS2578。
 */

// @ts-expect-error SessionEntry 是 W1b 在 runtime 定义的持久领域类型，spec 只导出 SessionEntryView
export type _NoPersistedSessionEntry = import('../../src/index.js').SessionEntry

// @ts-expect-error RunState 是旧 server 内部运行态接口名，新契约不用此名
export type _NoRunState = import('../../src/index.js').RunState

// @ts-expect-error proof 绑定类型是 runtime 内部治理面，spec 不定义、不导出
export type _NoOperationProofBinding = import('../../src/index.js').OperationProofBinding

// @ts-expect-error proof 令牌类型是 runtime 内部治理面
export type _NoOperationProofToken = import('../../src/index.js').OperationProofToken

// @ts-expect-error 分发器端口请求类型属 runtime 内部治理模块（W2a 冻结），spec 不建
export type _NoOperationDispatchRequest = import('../../src/index.js').OperationDispatchRequest

// @ts-expect-error 分发器端口结果四臂类型属 runtime 内部治理模块（W2a 冻结），spec 不建
export type _NoOperationDispatchResult = import('../../src/index.js').OperationDispatchResult

// @ts-expect-error proof 签发函数是 runtime 内部治理面
export type _NoSignOperationProof = typeof import('../../src/index.js').signOperationProof

// @ts-expect-error proof 校验函数是 runtime 内部治理面
export type _NoVerifyOperationProof = typeof import('../../src/index.js').verifyOperationProof

// @ts-expect-error proof 密钥 material 是 runtime 内部治理面
export type _NoConfirmationSecret = typeof import('../../src/index.js').confirmationSecret

// @ts-expect-error pi 类型不得进入 spec 公开面
export type _NoAgentEvent = import('../../src/index.js').AgentEvent

// @ts-expect-error 旧 UiNavigateView 已删除，无兼容别名
export type _NoUiNavigateView = import('../../src/index.js').UiNavigateView

// @ts-expect-error 旧 UiNavigatePayload 已从 spec 公开面删除
export type _NoUiNavigatePayload = import('../../src/index.js').UiNavigatePayload
