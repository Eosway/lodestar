import type { CapabilitiesView as CapabilitiesViewOfSpec, CapabilityToolView, WithheldCapabilityView } from '@eosway/lodestar-spec'

/**
 * 内部能力诊断形状仍定义在 spec（`packages/lodestar-spec/src/capabilities.ts`），这里只保留
 * 历史上的三个别名，让既有 import 不必动。
 *
 * `CapabilitiesView` 仅用于服务端内部诊断，不是 N14 公开响应体；`GET /capabilities`（N14）
 * 返回 `CapabilitiesCatalogView` 最小 `{ tools }` 目录（见 `packages/lodestar-spec/src/conversations.ts`），
 * 不含 `capset`/`writeTools`/`withheld`/`diagnostics`。
 */
export type CapabilitiesView = CapabilitiesViewOfSpec

/** 被扣下的工具：`reason` 指向环境开关，和资产声明诊断（`diagnostics`）是两件事。 */
export type WithheldCapability = WithheldCapabilityView

/**
 * 能力面里的一个工具。
 *
 * 从 `string[]` 换成对象，是因为消费方需要的不止名字：面板要显示中文标题，审计/运维要按类别筛，
 * 渲染器要知道这个结果该怎么画。三者都在 manifest 里，再让每个消费方自己去查一遍等于把
 * 「工具清单」这个事实拆成三处。
 */
export type CapabilityTool = CapabilityToolView
