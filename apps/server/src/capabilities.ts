import type { CapabilitiesView as CapabilitiesViewOfSpec, CapabilityToolView, WithheldCapabilityView } from '@eosway/lodestar-spec'

/**
 * `GET /capabilities` 的响应形状住在 spec 里（`packages/lodestar-spec/src/capabilities.ts`）。
 *
 * 它是跨进程的线上形状，服务端与客户端必须读同一份定义——手抄一份在这里，
 * 两边就会各自漂移，而且没有任何东西钉得住。这里只保留历史上的三个名字，
 * 让既有 import 不必动。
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
