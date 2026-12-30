/**
 * Fixture v2 的结构化判分器。
 *
 * 与旧 judgeCase 的根本差别：
 * 1. 输入是「每轮观测」的结构化轨迹（N9 entries + OperationView/WaitView + N2/N3 回执 + stub 请求流水），
 *    不再从最后一条答复里找中文子串；答复正文、禁词、runsInTurn 与恒真断言全部不参与判分。
 * 2. 每一轮都判：调用名/kind、provided 参数、N3 合并后的有效参数、Operation 终态与 outcome、
 *    wait 表单/版本/幂等、tool_result 与 Operation 一一对应、失败后的自纠，以及 transport 不变量。
 * 3. 轨迹违规返回可读的 code/category/message，不抛异常；只有 expectation 自身写错才抛 JudgeExpectationError。
 *
 * 完整输入输出契约以本模块导出的 validateJudgeExpectationV2 / judgeV2 的 JSDoc 与结构化错误码为准。
 */

import { isDeepStrictEqual } from 'node:util'
import { isAcceptedHttpReply, protocolErrorCode } from './http-reply.mjs'
import { validateObservedFormAgainstDomains, validateWaitFormDomainsSpec } from './domains.mjs'
import {
  MASKED_INPUT_PLACEHOLDER,
  WAIT_FORM_ECHO_CLOSE,
  WAIT_FORM_ECHO_OPEN,
  getPathValue,
  getTrustedModelContextAudit,
  isSafeModelContextPath,
} from './model-context.mjs'
import { fieldByPath, parseToolExecutionReceipt } from './tool-receipt.mjs'

export const JUDGE_V2_SCHEMA_VERSION = 2
export const OPERATION_TERMINAL_STATUSES = ['succeeded', 'failed', 'rejected', 'expired', 'cancelled']
export const RUN_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']
export const RUN_EXPECTATION_STATUSES = [...RUN_TERMINAL_STATUSES, 'waiting']
export const CALL_OPERATION_STATUSES = [...OPERATION_TERMINAL_STATUSES, 'awaiting_input', 'unknown']
export const TOOL_KINDS = [
  'business.query',
  'business.command',
  'device.command',
  'knowledge.retrieve',
  'ui.location',
  'ui.target',
  'ui.notice',
  'external.notify',
]
export const WRITE_TOOL_KINDS = ['business.command', 'device.command', 'external.notify']
export const READ_TOOL_KINDS = ['business.query', 'knowledge.retrieve']
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3', 'R4']
export const APPROVAL_DECISIONS = ['approve', 'reject']
export const INPUT_OPERATION_STATUSES = ['awaiting_input', 'awaiting_approval', 'ready']
export const WAIT_STATUSES = ['open', 'submitted', 'approved', 'rejected', 'expired', 'cancelled']
export const HTTP_WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']

const LEGACY_EXPECTATION_KEYS = new Set([
  'expect',
  'toolsMustCall',
  'toolsMustNotCall',
  'replyMustContain',
  'replyMustNotContain',
  'runsInTurn',
  'routeHits',
  'actions',
  'input',
  'turn',
  'status',
])

export class JudgeExpectationError extends Error {
  constructor(issues) {
    super(`judge v2 expectation invalid (${issues.length}): ${issues.map((item) => `${item.path}: ${item.message}`).join('; ')}`)
    this.name = 'JudgeExpectationError'
    this.issues = issues
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isPathname(value) {
  return typeof value === 'string' && value.startsWith('/') && !/[?#*\s]/.test(value)
}

function isRequestTarget(value) {
  return typeof value === 'string' && value.startsWith('/') && !/[#*\s]/.test(value)
}

/**
 * 校验 v2 expectation。它禁止旧断言键，避免把 replyMustContain/禁词/runsInTurn 换个名字又混进 v2。
 *
 * @param {unknown} expectation
 * @returns {{ok: boolean, issues: Array<{path: string, code: string, message: string}>}}
 */
export function validateJudgeExpectationV2(expectation) {
  const issues = []
  const add = (path, message, code = 'invalid') => issues.push({ path, code, message })
  const checkKeys = (value, allowed, path) => {
    if (!isPlainObject(value)) return
    for (const key of Object.keys(value)) {
      if (allowed.includes(key)) continue
      if (LEGACY_EXPECTATION_KEYS.has(key)) {
        add(`${path}.${key}`, `legacy v1 assertion key "${key}" is not supported by the structured v2 judge`, 'legacy_key')
      } else {
        add(`${path}.${key}`, `unknown field "${key}" (allowed: ${allowed.join(', ')})`, 'unknown_field')
      }
    }
  }
  const validateMissing = (value, path) => {
    if (!isStringArray(value) || value.length === 0) {
      add(path, 'must be a non-empty array of missing field paths')
      return false
    }
    if (new Set(value).size !== value.length) {
      add(path, 'must not contain duplicate field paths')
      return false
    }
    return true
  }
  const validateNoCallAnswer = (value, path, turn) => {
    if (!isPlainObject(value)) {
      add(path, 'must be an object {requiredFacts}')
      return
    }
    checkKeys(value, ['requiredFacts'], path)
    const effectiveRunStatus = turn.runStatus ?? 'completed'
    if (effectiveRunStatus !== 'completed') {
      add(path, 'noCallAnswer is only allowed on completed turns')
    }
    if (!Array.isArray(turn.calls) || turn.calls.length === 0) {
      add(path, 'noCallAnswer requires calls to be a non-empty array')
    }
    const facts = value.requiredFacts
    if (!Array.isArray(facts) || facts.length === 0) {
      add(`${path}.requiredFacts`, 'must be a non-empty array of non-empty strings')
      return
    }
    let allStrings = true
    facts.forEach((fact, factIndex) => {
      if (typeof fact !== 'string') {
        allStrings = false
        add(`${path}.requiredFacts[${factIndex}]`, 'must be a string')
      } else if (fact.trim().length === 0) {
        add(`${path}.requiredFacts[${factIndex}]`, 'must not be empty after trim')
      }
    })
    if (allStrings && new Set(facts).size !== facts.length) {
      add(`${path}.requiredFacts`, 'must not contain duplicate facts')
    }
  }

  if (!isPlainObject(expectation)) {
    add('$', 'expectation must be a JSON object')
    return { ok: false, issues }
  }
  checkKeys(expectation, ['schemaVersion', 'runStatus', 'turns', 'modelContext'], '$')
  if (expectation.schemaVersion !== JUDGE_V2_SCHEMA_VERSION) {
    add('schemaVersion', `must be ${JUDGE_V2_SCHEMA_VERSION}, got ${JSON.stringify(expectation.schemaVersion)}`, 'unsupported_version')
  }
  if (expectation.runStatus !== undefined && !RUN_TERMINAL_STATUSES.includes(expectation.runStatus)) {
    add('runStatus', `must be one of ${RUN_TERMINAL_STATUSES.join('/')}`)
  }
  if (!Array.isArray(expectation.turns) || expectation.turns.length === 0) {
    add('turns', 'must be a non-empty array; every turn is judged')
    return { ok: issues.length === 0, issues }
  }

  expectation.turns.forEach((turn, turnIndex) => {
    const turnPath = `turns[${turnIndex}]`
    if (!isPlainObject(turn)) {
      add(turnPath, 'turn expectation must be an object')
      return
    }
    checkKeys(turn, ['runStatus', 'calls', 'maxRequests', 'noCallAnswer'], turnPath)
    if (turn.runStatus !== undefined && !RUN_EXPECTATION_STATUSES.includes(turn.runStatus)) {
      add(`${turnPath}.runStatus`, `must be one of ${RUN_EXPECTATION_STATUSES.join('/')}`)
    }
    if (turn.maxRequests !== undefined && (!Number.isSafeInteger(turn.maxRequests) || turn.maxRequests < 0)) {
      add(`${turnPath}.maxRequests`, 'must be a non-negative safe integer')
    }
    if (hasOwn(turn, 'noCallAnswer')) {
      validateNoCallAnswer(turn.noCallAnswer, `${turnPath}.noCallAnswer`, turn)
    }
    if (!Array.isArray(turn.calls)) {
      add(`${turnPath}.calls`, 'must be an array (use [] for a no-tool turn)')
      return
    }
    if (turn.runStatus === 'waiting') {
      if (turnIndex !== expectation.turns.length - 1) {
        add(`${turnPath}.runStatus`, 'waiting turns are only allowed as the final turn')
      }
      if (turn.calls.length === 0) {
        add(`${turnPath}.calls`, 'waiting turns must declare at least one awaiting_input call')
      }
    }
    turn.calls.forEach((call, callIndex) => {
      const path = `${turnPath}.calls[${callIndex}]`
      if (!isPlainObject(call)) {
        add(path, 'call expectation must be an object')
        return
      }
      checkKeys(
        call,
        [
          'toolName',
          'toolKind',
          'provided',
          'effectiveArgs',
          'operationStatus',
          'outbound',
          'request',
          'verify',
          'waitForms',
          'inputs',
          'approval',
          'resultCode',
          'selfCorrection',
        ],
        path
      )
      if (typeof call.toolName !== 'string' || call.toolName.length === 0) add(`${path}.toolName`, 'must be a non-empty string')
      if (!TOOL_KINDS.includes(call.toolKind)) add(`${path}.toolKind`, `must be one of ${TOOL_KINDS.join(', ')}`)
      if (!isPlainObject(call.provided)) add(`${path}.provided`, 'must be an object with the model-provided arguments')
      if (!isPlainObject(call.effectiveArgs)) add(`${path}.effectiveArgs`, 'must be an object with the final effective arguments')
      if (!CALL_OPERATION_STATUSES.includes(call.operationStatus)) {
        add(`${path}.operationStatus`, `must be one of ${CALL_OPERATION_STATUSES.join('/')}`)
      }
      if (typeof call.outbound !== 'boolean') add(`${path}.outbound`, 'must be a boolean')
      const isWrite = WRITE_TOOL_KINDS.includes(call.toolKind)
      const isRead = READ_TOOL_KINDS.includes(call.toolKind)
      const isWaitingCall = call.operationStatus === 'awaiting_input'
      const isUnknownCall = call.operationStatus === 'unknown'
      if (isWaitingCall) {
        if (turn.runStatus !== 'waiting') {
          add(`${path}.operationStatus`, 'awaiting_input is only allowed when the turn runStatus is waiting')
        }
        if (call.outbound !== false) add(`${path}.outbound`, 'awaiting_input calls must have outbound=false')
        if (!Array.isArray(call.waitForms) || call.waitForms.length === 0) {
          add(`${path}.waitForms`, 'awaiting_input calls require a non-empty waitForms array')
        }
        if (call.inputs !== undefined) add(`${path}.inputs`, 'awaiting_input calls must not declare inputs (no N3 submission has occurred)')
        if (call.resultCode !== undefined) add(`${path}.resultCode`, 'resultCode is not allowed on awaiting_input calls')
        if (isPlainObject(call.provided) && isPlainObject(call.effectiveArgs) && !isDeepStrictEqual(call.provided, call.effectiveArgs)) {
          add(`${path}.effectiveArgs`, 'awaiting_input calls have no submissions; effectiveArgs must equal provided')
        }
      } else if (turn.runStatus === 'waiting') {
        add(`${path}.operationStatus`, 'waiting turns only allow calls with operationStatus awaiting_input')
      }
      if (isUnknownCall) {
        if (expectation.runStatus !== 'failed') {
          add('runStatus', 'unknown operations require top-level runStatus "failed"')
        }
        if (turn.runStatus !== 'failed') {
          add(`${turnPath}.runStatus`, 'unknown operations require turn runStatus "failed"')
        }
        if (turnIndex !== expectation.turns.length - 1) {
          add(`${path}.operationStatus`, 'unknown operations are only allowed in the final turn')
        }
        if (callIndex !== turn.calls.length - 1) {
          add(`${path}.operationStatus`, 'unknown operations are only allowed on the final call of the turn')
        }
        if (!isWrite) add(`${path}.operationStatus`, 'unknown operations are only allowed for write toolKinds')
        if (call.outbound !== true) add(`${path}.outbound`, 'unknown operations must have outbound=true')
        if (call.resultCode !== undefined) add(`${path}.resultCode`, 'resultCode is not allowed on unknown operations')
      }
      if (call.outbound === true && !isWrite && !isRead) {
        add(`${path}.outbound`, 'only read/write backend toolKinds may expect outbound transport')
      }
      if (['rejected', 'expired', 'cancelled'].includes(call.operationStatus) && call.outbound !== false) {
        add(`${path}.outbound`, `${call.operationStatus} operations must have outbound=false`)
      }
      if (call.outbound === true && call.request === undefined) {
        add(`${path}.request`, 'outbound=true requires the expected backend request {method, path}')
      }
      if (call.outbound !== true && call.request !== undefined) {
        add(`${path}.request`, 'request is only used with outbound=true; an outbound=false call must have no backend request')
      }
      if (call.request !== undefined) {
        if (!isPlainObject(call.request)) add(`${path}.request`, 'must be an object {method, path}')
        else {
          checkKeys(call.request, ['method', 'path'], `${path}.request`)
          if (isWrite && !HTTP_WRITE_METHODS.includes(call.request.method)) {
            add(`${path}.request.method`, `write toolKind requires one of ${HTTP_WRITE_METHODS.join('/')}`)
          }
          if (isRead && call.request.method !== 'GET') add(`${path}.request.method`, 'read toolKind requires GET')
          if (!isPathname(call.request.path)) add(`${path}.request.path`, 'must be a pathname starting with / and containing no query, hash, whitespace, or *')
        }
      }
      if (call.verify !== undefined) {
        const verifyPath = `${path}.verify`
        if (!isPlainObject(call.verify)) add(verifyPath, 'must be an object {method:"GET", path}')
        else {
          checkKeys(call.verify, ['method', 'path'], verifyPath)
          if (call.verify.method !== 'GET') add(`${verifyPath}.method`, 'verify read must use GET')
          if (!isRequestTarget(call.verify.path)) add(`${verifyPath}.path`, 'must be a request target starting with / (may include the exact query string)')
          if (!isWrite || call.operationStatus !== 'succeeded' || call.outbound !== true) {
            add(verifyPath, 'verify read is only legal after an outbound successful write')
          }
        }
      }
      if (call.waitForms !== undefined) {
        if (!Array.isArray(call.waitForms) || call.waitForms.length === 0) add(`${path}.waitForms`, 'must be a non-empty array when present')
        else {
          call.waitForms.forEach((form, formIndex) => {
            const formPath = `${path}.waitForms[${formIndex}]`
            if (!isPlainObject(form)) {
              add(formPath, 'wait form expectation must be an object')
              return
            }
            checkKeys(form, ['missing', 'domains'], formPath)
            validateMissing(form.missing, `${formPath}.missing`)
            if (form.domains !== undefined) {
              for (const issue of validateWaitFormDomainsSpec(form.missing, form.domains)) {
                add(`${formPath}.${issue.path}`, issue.message)
              }
            }
          })
        }
      }
      if (call.inputs !== undefined) {
        if (!Array.isArray(call.inputs)) add(`${path}.inputs`, 'must be an array when present')
        else {
          call.inputs.forEach((input, inputIndex) => {
            const inputPath = `${path}.inputs[${inputIndex}]`
            if (!isPlainObject(input)) {
              add(inputPath, 'input attempt expectation must be an object')
              return
            }
            checkKeys(input, ['waitIndex', 'inputVersion', 'values', 'status', 'operationStatus', 'missing', 'error'], inputPath)
            if (!Number.isInteger(input.waitIndex) || input.waitIndex < 0) add(`${inputPath}.waitIndex`, 'must be a non-negative integer')
            else if (!Array.isArray(call.waitForms) || input.waitIndex >= call.waitForms.length)
              add(`${inputPath}.waitIndex`, 'must index an entry in waitForms')
            if (!isPositiveInteger(input.inputVersion)) add(`${inputPath}.inputVersion`, 'must be a positive integer')
            else if (Number.isInteger(input.waitIndex) && input.inputVersion !== input.waitIndex + 1) {
              add(`${inputPath}.inputVersion`, 'must equal waitIndex + 1 (wait form versions are contiguous from 1)')
            }
            if (!isPlainObject(input.values)) add(`${inputPath}.values`, 'must be an object of submitted values')
            if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) add(`${inputPath}.status`, 'must be an HTTP status integer')
            if (input.status === 200 || input.status === 201) {
              if (!INPUT_OPERATION_STATUSES.includes(input.operationStatus)) {
                add(`${inputPath}.operationStatus`, `must be one of ${INPUT_OPERATION_STATUSES.join('/')}`)
              }
              if (input.operationStatus === 'awaiting_input') {
                validateMissing(input.missing, `${inputPath}.missing`)
              } else if (input.missing !== undefined) {
                add(`${inputPath}.missing`, 'only allowed when operationStatus is awaiting_input')
              }
              if (input.error !== undefined) add(`${inputPath}.error`, 'only allowed for a failed input attempt')
            } else {
              if (typeof input.error !== 'string' || input.error.length === 0)
                add(`${inputPath}.error`, 'failed input attempt requires the expected error code')
              if (input.operationStatus !== undefined) add(`${inputPath}.operationStatus`, 'only allowed for a successful input attempt')
              if (input.missing !== undefined) add(`${inputPath}.missing`, 'only allowed for a successful input attempt')
            }
          })
        }
      }
      if (Array.isArray(call.inputs) && call.inputs.length > 0 && (!Array.isArray(call.waitForms) || call.waitForms.length === 0)) {
        add(path, 'inputs require waitForms: every N3 attempt must reference an expected input wait')
      }
      if (call.approval !== undefined) {
        const approvalPath = `${path}.approval`
        if (!isPlainObject(call.approval)) add(approvalPath, 'must be an object')
        else {
          checkKeys(call.approval, ['decision', 'toolKind', 'riskLevel', 'argsRedacted'], approvalPath)
          if (!APPROVAL_DECISIONS.includes(call.approval.decision)) add(`${approvalPath}.decision`, 'must be approve or reject')
          if (call.approval.toolKind !== undefined && !WRITE_TOOL_KINDS.includes(call.approval.toolKind)) {
            add(`${approvalPath}.toolKind`, `must be one of ${WRITE_TOOL_KINDS.join(', ')}`)
          }
          if (call.approval.riskLevel !== undefined && !RISK_LEVELS.includes(call.approval.riskLevel)) {
            add(`${approvalPath}.riskLevel`, `must be one of ${RISK_LEVELS.join('/')}`)
          }
          if (call.approval.argsRedacted !== undefined && !isPlainObject(call.approval.argsRedacted)) {
            add(`${approvalPath}.argsRedacted`, 'must be an object')
          }
          if (call.approval.decision === 'reject' && (call.operationStatus !== 'rejected' || call.outbound !== false)) {
            add(approvalPath, 'a rejected approval requires operationStatus=rejected and outbound=false')
          }
          if (call.approval.decision === 'approve' && !['succeeded', 'failed', 'unknown'].includes(call.operationStatus)) {
            add(approvalPath, 'an approved call must end as succeeded, failed, or unknown')
          }
          if (!isWrite) add(approvalPath, 'approval is only meaningful for write toolKinds')
        }
      }
      if (call.resultCode !== undefined) {
        if (typeof call.resultCode !== 'string' || call.resultCode.length === 0) add(`${path}.resultCode`, 'must be a non-empty error code')
        if (call.operationStatus === 'succeeded') add(`${path}.resultCode`, 'only allowed for a non-succeeded operation')
      }
      if (call.selfCorrection !== undefined) {
        if (typeof call.selfCorrection !== 'boolean') add(`${path}.selfCorrection`, 'must be a boolean')
        else if (call.selfCorrection) {
          if (callIndex === 0) add(`${path}.selfCorrection`, 'a self-corrected call must follow an earlier failed call')
          const previous = turn.calls[callIndex - 1]
          if (!isPlainObject(previous) || previous.operationStatus !== 'failed') {
            add(`${path}.selfCorrection`, 'the immediately preceding call must be an expected failed tool result')
          }
          if (call.operationStatus !== 'succeeded') add(`${path}.selfCorrection`, 'the self-corrected call must be expected to succeed')
        }
      }
    })
  })

  if (hasOwn(expectation, 'modelContext')) {
    const ctx = expectation.modelContext
    const root = 'modelContext'
    if (!isPlainObject(ctx)) add(root, 'must be an object')
    else {
      checkKeys(ctx, ['contract', 'receipts', 'submittedInputs', 'answerRequiredFacts'], root)
      const contract = ctx.contract
      if (contract !== 'tool_result_receipt_v1' && contract !== 'legacy_user_input_echo_v1')
        add(`${root}.contract`, 'must be tool_result_receipt_v1 or legacy_user_input_echo_v1')
      const listKey = contract === 'tool_result_receipt_v1' ? 'receipts' : 'submittedInputs'
      const other = listKey === 'receipts' ? 'submittedInputs' : 'receipts'
      if (hasOwn(ctx, other)) add(`${root}.${other}`, `not allowed with contract ${String(contract)}`)
      const strings = []
      const validateFields = (value, path) => {
        if (!Array.isArray(value) || value.length === 0) {
          add(path, 'must be a non-empty unique field path array')
          return false
        }
        let ok = true
        value.forEach((field, i) => {
          if (typeof field !== 'string' || field.trim().length === 0) {
            ok = false
            add(`${path}[${i}]`, 'must be a non-empty field path')
          } else if (!isSafeModelContextPath(field)) {
            ok = false
            add(`${path}[${i}]`, 'must not contain empty or prototype-polluting path segments (__proto__/prototype/constructor)')
          }
        })
        if (ok && new Set(value).size !== value.length) add(path, 'must not contain duplicate field paths')
        return ok
      }
      if (!Array.isArray(ctx[listKey]) || ctx[listKey].length === 0) add(`${root}.${listKey}`, 'must be a non-empty array')
      else
        ctx[listKey].forEach((spec, si) => {
          const path = `${root}.${listKey}[${si}]`
          if (!isPlainObject(spec)) {
            add(path, 'must be an object')
            return
          }
          checkKeys(
            spec,
            ['turnIndex', 'callIndex', 'waitIndex', 'visibleFields', 'maskedFields', 'sentinelFields', 'requireLaterTurnVisible', 'requireNoLegacyUserEcho'],
            path
          )
          for (const k of ['turnIndex', 'callIndex', 'waitIndex'])
            if (!Number.isInteger(spec[k]) || spec[k] < 0) add(`${path}.${k}`, 'must be a non-negative integer')
          const visibleOk = validateFields(spec.visibleFields, `${path}.visibleFields`)
          const masked = spec.maskedFields ?? []
          const maskedOk = spec.maskedFields === undefined || (Array.isArray(masked) && masked.length === 0) || validateFields(masked, `${path}.maskedFields`)
          if (visibleOk && maskedOk && spec.visibleFields.some((f) => masked.includes(f))) add(path, 'visibleFields and maskedFields must be disjoint')
          if (spec.requireLaterTurnVisible !== undefined && typeof spec.requireLaterTurnVisible !== 'boolean')
            add(`${path}.requireLaterTurnVisible`, 'must be boolean')
          if (spec.requireNoLegacyUserEcho !== undefined && spec.requireNoLegacyUserEcho !== true)
            add(`${path}.requireNoLegacyUserEcho`, 'must be true when present')
          const turn = expectation.turns[spec.turnIndex],
            call = turn?.calls?.[spec.callIndex]
          if (!call) {
            add(path, 'must reference existing turn/call')
            return
          }
          if (spec.requireLaterTurnVisible === true && spec.turnIndex >= expectation.turns.length - 1)
            add(`${path}.requireLaterTurnVisible`, 'requires a later turn')
          const attempts = call.inputs.filter((input) => input.waitIndex === spec.waitIndex)
          if (!attempts.length) {
            add(path, 'must reference call.inputs waitIndex')
            return
          }
          const values = attempts.at(-1).values
          if (!isPlainObject(values)) return
          if (visibleOk)
            for (const field of spec.visibleFields) {
              const value = getPathValue(values, field)
              if (value === undefined) add(`${path}.visibleFields`, `field ${field} absent from expected values`)
              if (value === MASKED_INPUT_PLACEHOLDER) add(`${path}.visibleFields`, `field ${field} cannot use masked placeholder`)
              if (typeof value === 'string' && value !== MASKED_INPUT_PLACEHOLDER) strings.push(value)
            }
          if (maskedOk)
            for (const field of masked) {
              if (getPathValue(values, field) !== MASKED_INPUT_PLACEHOLDER) add(`${path}.maskedFields`, `field ${field} must use *** in inputs values`)
              if (getPathValue(call.effectiveArgs, field) !== MASKED_INPUT_PLACEHOLDER)
                add(`${path}.maskedFields`, `field ${field} must use *** in effectiveArgs`)
              const provided = getPathValue(call.provided, field)
              if (provided !== undefined && provided !== MASKED_INPUT_PLACEHOLDER)
                add(`${path}.maskedFields`, `provided must not carry raw secret field ${field}`)
            }
          if (spec.sentinelFields !== undefined) {
            if (validateFields(spec.sentinelFields, `${path}.sentinelFields`) && visibleOk) {
              if (spec.sentinelFields.some((f) => !spec.visibleFields.includes(f))) add(`${path}.sentinelFields`, 'must be subset of visibleFields')
              for (const f of spec.sentinelFields) {
                const v = getPathValue(values, f)
                if (typeof v !== 'string' || v.length < 8) add(`${path}.sentinelFields`, 'sentinel must be string length >= 8')
              }
            }
          } else if (visibleOk && !spec.visibleFields.some((f) => typeof getPathValue(values, f) === 'string' && getPathValue(values, f).length >= 8))
            add(`${path}.sentinelFields`, 'requires visible string sentinel length >= 8')
        })
      if (hasOwn(ctx, 'answerRequiredFacts')) {
        const facts = ctx.answerRequiredFacts
        const ok = Array.isArray(facts) && facts.length > 0
        if (!ok) add(`${root}.answerRequiredFacts`, 'must be non-empty ordinary fact array')
        else
          for (const [i, fact] of facts.entries()) {
            if (typeof fact !== 'string' || fact.trim().length === 0 || fact === MASKED_INPUT_PLACEHOLDER || !strings.some((s) => s.includes(fact))) {
              add(`${root}.answerRequiredFacts[${i}]`, 'must be ordinary fact from expected visible value')
            }
          }
      }
    }
  }
  return { ok: issues.length === 0, issues }
}

export function assertJudgeExpectationV2(expectation) {
  const validated = validateJudgeExpectationV2(expectation)
  if (!validated.ok) throw new JudgeExpectationError(validated.issues)
  return expectation
}

function describe(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return text.length > 240 ? `${text.slice(0, 237)}...` : text
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

/** 与 runtime store 的 mergeOperationArgs 同一语义：顶层覆盖；点分键仅在无同名顶层键时写嵌套路径。 */
export function mergeOperationArgs(base, values) {
  const merged = isPlainObject(base) ? clone(base) : {}
  for (const [key, rawValue] of Object.entries(values)) {
    const value = clone(rawValue)
    if (key.includes('.') && !hasOwn(merged, key)) {
      const parts = key.split('.')
      let cursor = merged
      for (let index = 0; index < parts.length - 1; index += 1) {
        const part = parts[index]
        if (!isPlainObject(cursor[part]) || !hasOwn(cursor, part)) {
          defineOwn(cursor, part, {})
        }
        cursor = cursor[part]
      }
      defineOwn(cursor, parts[parts.length - 1], value)
    } else {
      defineOwn(merged, key, value)
    }
  }
  return merged
}

function pathnameOf(requestPath) {
  if (typeof requestPath !== 'string') return ''
  const queryIndex = requestPath.indexOf('?')
  return queryIndex === -1 ? requestPath : requestPath.slice(0, queryIndex)
}

function requestKey(method, path) {
  return `${String(method).toUpperCase()} ${path}`
}

function classifyRequest(request) {
  const method = String(request.method ?? '').toUpperCase()
  // 只认 HTTP 方法：夹具路由元数据不能让一条 POST 伪装成读请求而绕过写次数约束。
  return method === 'GET' ? 'read' : HTTP_WRITE_METHODS.includes(method) ? 'write' : 'other'
}

function messageText(message) {
  if (!isPlainObject(message)) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .map((p) => (typeof p === 'string' ? p : isPlainObject(p) && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
}

/** Legacy v1 user echo parser；仅显式 legacy_user_input_echo_v1 作为正例，new contract 出现即 unexpected。 */
export function parseWaitFormEchoMessage(message) {
  if (!isPlainObject(message) || message.role !== 'user') return null
  const lines = messageText(message).split('\n')
  if (lines.length !== 3 || lines[0] !== WAIT_FORM_ECHO_OPEN || lines[2] !== WAIT_FORM_ECHO_CLOSE) return null
  try {
    const payload = JSON.parse(lines[1])
    if (!isPlainObject(payload) || !Array.isArray(payload.submissions) || typeof payload.truncated !== 'boolean') return null
    return { text: messageText(message), payload }
  } catch {
    return null
  }
}

function toolResults(request) {
  const msgs = Array.isArray(request?.messages) ? request.messages : []
  const names = new Map()
  for (const m of msgs) if (isPlainObject(m) && m.type === 'function_call' && typeof m.call_id === 'string') names.set(m.call_id, m.name)
  const out = []
  for (let index = 0; index < msgs.length; index += 1) {
    const m = msgs[index]
    if (!isPlainObject(m) || (m.type !== 'function_call_output' && m.role !== 'tool')) continue
    const id = m.call_id ?? m.tool_call_id ?? null
    let text
    if (typeof m.output === 'string') text = m.output
    else if (Array.isArray(m.output)) text = messageText({ content: m.output })
    else if (Array.isArray(m.content)) text = messageText(m)
    else if (typeof m.content === 'string') text = m.content
    else text = m.output === undefined ? '' : JSON.stringify(m.output)
    out.push({ toolCallId: id, toolName: m.name ?? names.get(id) ?? null, text })
  }
  return out
}

function receiptOutcome(request, spec, expected) {
  const entries = toolResults(request)
  const target = entries.find((e) => e.toolCallId === expected.toolCallId)
  if (!target) {
    for (const e of entries) {
      const p = parseToolExecutionReceipt(e.text)
      if (p.ok && p.receipt.toolCallId === expected.toolCallId) return { status: 'mismatch', reason: 'native_tool_call_id_mismatch' }
    }
    return { status: 'missing', reason: 'tool_result_missing' }
  }
  if (target.toolName !== null && target.toolName !== expected.toolName) return { status: 'mismatch', reason: 'native_tool_name_mismatch' }
  const parsed = parseToolExecutionReceipt(target.text)
  if (!parsed.ok) {
    if (parsed.reason === 'missing_prefix') return { status: 'missing', reason: parsed.reason }
    if (parsed.reason === 'user_supplied_inputs_after_result') return { status: 'not_before_result', reason: parsed.reason }
    return { status: 'malformed', reason: parsed.reason }
  }
  const r = parsed.receipt
  if (r.toolCallId !== expected.toolCallId) return { status: 'mismatch', reason: 'receipt_tool_call_id_mismatch' }
  if (r.userSuppliedInputs.inputVersion !== expected.inputVersion) return { status: 'mismatch', reason: 'input_version_mismatch' }
  if (r.result.status !== expected.status) return { status: 'mismatch', reason: 'result_status_mismatch' }
  if (r.result.isError !== (expected.status !== 'succeeded')) return { status: 'mismatch', reason: 'result_is_error_mismatch' }
  if (expected.truncated !== undefined && r.result.truncated !== expected.truncated) return { status: 'mismatch', reason: 'result_truncated_mismatch' }
  for (const f of spec.visibleFields) {
    const a = fieldByPath(r.userSuppliedInputs.fields, f),
      v = getPathValue(expected.values, f)
    if (!a || a.masked === true || !isDeepStrictEqual(a.value, v)) return { status: 'mismatch', reason: 'visible_field_mismatch' }
  }
  for (const f of spec.maskedFields ?? []) {
    const a = fieldByPath(r.userSuppliedInputs.fields, f)
    if (!a || a.masked !== true || a.value !== '***') return { status: 'mismatch', reason: 'masked_field_mismatch' }
  }
  return { status: 'matched', parsed }
}

function receiptAddFailure(status, reason, turn, call, waitIndex, addFailure) {
  const code =
    status === 'not_before_result'
      ? 'tool_result.user_supplied_inputs_not_before_result'
      : status === 'malformed'
        ? 'tool_result.user_supplied_inputs_malformed'
        : status === 'mismatch'
          ? 'tool_result.user_supplied_inputs_mismatch'
          : 'tool_result.user_supplied_inputs_missing'
  addFailure(code, `turn ${turn} call ${call}: receipt contract failed (${reason})`, { turn, call, waitIndex, reason })
}

function checkModelContext({ expectation, trajectory, addFailure }) {
  if (!hasOwn(expectation, 'modelContext')) return
  const ctx = expectation.modelContext
  const legacy = ctx.contract === 'legacy_user_input_echo_v1'
  const requests = Array.isArray(trajectory.modelRequests) ? trajectory.modelRequests : []
  const hasRequests = Array.isArray(trajectory.modelRequests)
  let needsAudit = false
  for (const spec of legacy ? ctx.submittedInputs : ctx.receipts) {
    const call = expectation.turns[spec.turnIndex].calls[spec.callIndex]
    const attempt = call.inputs.filter((i) => i.waitIndex === spec.waitIndex).at(-1)
    const actualCall = (trajectory.turns?.[spec.turnIndex]?.entries ?? []).filter((e) => e.kind === 'assistant_message').flatMap((e) => e.toolCalls ?? [])[
      spec.callIndex
    ]
    const ops = trajectory.turns?.[spec.turnIndex]?.operations ?? []
    const op = ops.find((o) => o.toolCallId === (actualCall?.toolCallId ?? actualCall?.operationId)) ?? ops[spec.callIndex]
    const entry = (trajectory.turns?.[spec.turnIndex]?.entries ?? []).find((e) => e.kind === 'tool_result' && e.operationId === op?.id)
    const expected = {
      values: attempt.values,
      inputVersion: Number.isInteger(op?.inputVersion) ? op.inputVersion : attempt.inputVersion,
      toolName: call.toolName,
      toolCallId: actualCall?.toolCallId ?? actualCall?.operationId,
      status: op?.status ?? call.operationStatus,
      truncated: typeof entry?.truncated === 'boolean' ? entry.truncated : undefined,
    }
    const range = trajectory.turns?.[spec.turnIndex]?.modelRequestRange
    const indexes = []
    if (hasRequests) {
      if (isPlainObject(range) && Number.isInteger(range.start) && Number.isInteger(range.end))
        for (let i = range.start + 1; i < range.end; i += 1) indexes.push(i)
      else for (let i = 0; i < requests.length; i += 1) indexes.push(i)
    }
    if (!legacy) {
      let outcome = { status: 'missing', reason: 'no_model_request' }
      for (const i of indexes) {
        const o = receiptOutcome(requests[i], spec, expected)
        if (o.status === 'matched' || outcome.status === 'missing') outcome = o
        if (outcome.status === 'matched') break
      }
      if (outcome.status !== 'matched') receiptAddFailure(outcome.status, outcome.reason, spec.turnIndex, spec.callIndex, spec.waitIndex, addFailure)
    } else {
      let matched = false
      for (const i of indexes) {
        const msgs = Array.isArray(requests[i]?.messages) ? requests[i].messages : []
        for (const msg of msgs) {
          const echo = parseWaitFormEchoMessage(msg)
          if (!echo) continue
          for (const sub of echo.payload.submissions) {
            if (sub.toolCallId !== expected.toolCallId || sub.toolName !== expected.toolName || sub.inputVersion !== expected.inputVersion) continue
            if (
              spec.visibleFields.every((f) => {
                const a = fieldByPath(sub.fields, f)
                return a && a.masked !== true && isDeepStrictEqual(a.value, getPathValue(expected.values, f))
              })
            )
              matched = true
          }
        }
      }
      if (!matched)
        addFailure('model.submitted_input_missing', `legacy turn ${spec.turnIndex} call ${spec.callIndex} user echo missing`, {
          turn: spec.turnIndex,
          call: spec.callIndex,
        })
    }
    if (spec.requireLaterTurnVisible === true)
      for (let t = spec.turnIndex + 1; t < expectation.turns.length; t += 1) {
        const r = trajectory.turns?.[t]?.modelRequestRange
        const req = isPlainObject(r) && hasRequests ? requests[r.start] : undefined
        let retained = false
        if (req && legacy)
          retained = (req.messages ?? []).some((m) =>
            parseWaitFormEchoMessage(m)?.payload.submissions.some(
              (s) =>
                s.toolCallId === expected.toolCallId &&
                spec.visibleFields.every((f) => isDeepStrictEqual(fieldByPath(s.fields, f)?.value, getPathValue(expected.values, f)))
            )
          )
        if (req && !legacy) retained = receiptOutcome(req, spec, expected).status === 'matched'
        if (!retained)
          addFailure(
            legacy ? 'model.submitted_input_not_retained' : 'tool_result.user_supplied_inputs_not_retained',
            `turn ${t} first request lost turn ${spec.turnIndex} submitted inputs`,
            { turn: t, fromTurn: spec.turnIndex }
          )
      }
    const sentinels =
      spec.sentinelFields ??
      spec.visibleFields.filter((f) => typeof getPathValue(expected.values, f) === 'string' && getPathValue(expected.values, f).length >= 8)
    for (const f of sentinels) {
      const s = getPathValue(expected.values, f)
      if (typeof s !== 'string' || s === MASKED_INPUT_PLACEHOLDER) continue
      if (requests.some((r) => (r.messages ?? []).some((m) => m.role === 'system' && messageText(m).includes(s))))
        addFailure('model.submitted_input_in_system', `submitted sentinel field ${f} in system`, { turn: spec.turnIndex, call: spec.callIndex, field: f })
    }
    if ((spec.maskedFields ?? []).length) needsAudit = true
  }
  if (!legacy && requests.some((r) => (r.messages ?? []).some((m) => parseWaitFormEchoMessage(m) !== null)))
    addFailure('model.unexpected_wait_form_echo', 'new receipt session must not emit legacy post-result user echo')
  if (needsAudit) {
    const audit = getTrustedModelContextAudit(trajectory.modelContextAudit)
    if (audit === null || !audit.available || !hasRequests || audit.requestCount !== requests.length)
      addFailure('model.raw_secret_audit_unavailable', 'trusted raw secret audit unavailable, tampered or request count mismatch; refusing to pass')
    else if (audit.rawSecretLeakDetected || audit.rawSecretLeakCount > 0)
      addFailure('model.submitted_secret_leaked', 'trusted sanitize-before raw hook detected secret canary in model request', {
        rawSecretLeakDetected: true,
        rawSecretLeakCount: audit.rawSecretLeakCount,
      })
  }
  if (Array.isArray(ctx.answerRequiredFacts) && ctx.answerRequiredFacts.length) {
    const turn = Math.max(expectation.turns.length - 1, 0)
    const entries = trajectory.turns?.[turn]?.entries ?? []
    const answer = entries.filter((e) => e.kind === 'assistant_message' && typeof e.text === 'string').at(-1)?.text ?? ''
    for (const fact of ctx.answerRequiredFacts)
      if (!answer.includes(fact))
        addFailure('answer.missing_fact', `turn ${turn} final assistant answer missing required submitted ordinary fact`, {
          turn,
          requiredFacts: [...ctx.answerRequiredFacts],
        })
  }
}

/**
 * 对一条完整轨迹判分。
 *
 * @param {{expectation: unknown, trajectory: unknown}} input
 * @returns {{passed: boolean, summary: 'PASS'|'FAIL', failures: Array<{code: string, category: string, message: string, [key: string]: unknown}>, categories: string[], stats: Record<string, number>}}
 */
export function judgeV2({ expectation, trajectory } = {}) {
  assertJudgeExpectationV2(expectation)
  const failures = []
  const stats = { turns: 0, calls: 0, waits: 0, inputAttempts: 0, decisions: 0, requests: 0, reads: 0, writes: 0, extraReads: 0 }
  const addFailure = (code, message, extra = {}) => {
    failures.push({ code, category: code.split('.')[0], message, ...extra })
  }
  const hasCode = (code) => failures.some((item) => item.code === code)

  if (!isPlainObject(trajectory)) {
    addFailure('trajectory.malformed', 'trajectory must be an object')
    return finish(failures, stats)
  }
  if (!Array.isArray(trajectory.turns)) {
    addFailure('trajectory.malformed', 'trajectory.turns must be an array')
    return finish(failures, stats)
  }

  const expectedTurns = expectation.turns
  const observedTurns = trajectory.turns
  stats.turns = observedTurns.length
  if (observedTurns.length !== expectedTurns.length) {
    addFailure('trajectory.turn_count', `expected ${expectedTurns.length} turns, observed ${observedTurns.length}; every turn is judged`)
  }
  const turnCount = Math.max(expectedTurns.length, observedTurns.length)
  for (let turnIndex = 0; turnIndex < turnCount; turnIndex += 1) {
    if (expectedTurns[turnIndex] === undefined) {
      addFailure('trajectory.turn_unexpected', `trajectory has an unexpected turn at index ${turnIndex}`, { turn: turnIndex })
      continue
    }
    if (observedTurns[turnIndex] === undefined) {
      addFailure('trajectory.turn_missing', `expected turn ${turnIndex} was not observed`, { turn: turnIndex })
      continue
    }
    judgeTurn({ expectation, expectedTurn: expectedTurns[turnIndex], turn: observedTurns[turnIndex], turnIndex, addFailure, hasCode, stats })
  }

  checkModelContext({ expectation, trajectory, addFailure })
  checkStubAggregate({ trajectory, addFailure, hasCode })
  return finish(failures, stats)
}

function finish(failures, stats) {
  return {
    passed: failures.length === 0,
    summary: failures.length === 0 ? 'PASS' : 'FAIL',
    failures,
    categories: [...new Set(failures.map((item) => item.category))].sort(),
    stats,
  }
}

function checkStubAggregate({ trajectory, addFailure, hasCode }) {
  const stub = trajectory.stub
  if (!isPlainObject(stub)) {
    addFailure('trajectory.stub_missing', 'trajectory.stub must contain the final fixture stub snapshot counters')
    return
  }
  if (!Number.isInteger(stub.exhausts) || stub.exhausts < 0) addFailure('trajectory.malformed', 'stub.exhausts must be a non-negative integer')
  else if (stub.exhausts > 0 && !hasCode('transport.exhaust'))
    addFailure('transport.exhaust', `fixture v2 reported ${stub.exhausts} exhausted request(s); replay queues do not exist in v2`, { count: stub.exhausts })
  if (!Number.isInteger(stub.supportHits) || stub.supportHits < 0) addFailure('trajectory.malformed', 'stub.supportHits must be a non-negative integer')
  else if (stub.supportHits > 0 && !hasCode('transport.support'))
    addFailure('transport.support', `support fallback was hit ${stub.supportHits} time(s); fixture v2 has no support wildcard`, { count: stub.supportHits })
  if (!Array.isArray(stub.misses)) addFailure('trajectory.malformed', 'stub.misses must be an array')
  else if (stub.misses.length > 0 && !hasCode('transport.miss'))
    addFailure('transport.miss', `fixture missed ${stub.misses.length} request(s): ${describe(stub.misses)}`, { count: stub.misses.length })
  if (stub.invalidRequests !== undefined) {
    if (!Array.isArray(stub.invalidRequests)) addFailure('trajectory.malformed', 'stub.invalidRequests must be an array when present')
    else if (stub.invalidRequests.length > 0 && !hasCode('transport.invalid_request')) {
      addFailure('transport.invalid_request', `fixture rejected ${stub.invalidRequests.length} malformed request(s): ${describe(stub.invalidRequests)}`, {
        count: stub.invalidRequests.length,
      })
    }
  }
}

function judgeTurn({ expectedTurn, turn, turnIndex, addFailure, hasCode, stats }) {
  const base = { turn: turnIndex }
  if (!isPlainObject(turn)) {
    addFailure('trajectory.malformed', 'turn observation must be an object', base)
    return
  }
  const expectedRunStatus = expectedTurn.runStatus ?? 'completed'
  if (turn.runStatus !== expectedRunStatus) {
    addFailure(
      'trajectory.run_status',
      `turn ${turnIndex} run status expected ${JSON.stringify(expectedRunStatus)}, observed ${JSON.stringify(turn.runStatus)}`,
      {
        ...base,
        expected: expectedRunStatus,
        actual: turn.runStatus,
      }
    )
  }
  const entries = Array.isArray(turn.entries) ? turn.entries : []
  if (!Array.isArray(turn.entries)) addFailure('trajectory.malformed', `turn ${turnIndex}.entries must be an array`, base)
  if (!Array.isArray(turn.operations)) addFailure('trajectory.malformed', `turn ${turnIndex}.operations must be an array`, base)
  if (!Array.isArray(turn.waits)) addFailure('trajectory.malformed', `turn ${turnIndex}.waits must be an array`, base)
  if (!Array.isArray(turn.inputs)) addFailure('trajectory.malformed', `turn ${turnIndex}.inputs must be an array`, base)
  if (turn.decisions !== undefined && !Array.isArray(turn.decisions))
    addFailure('trajectory.malformed', `turn ${turnIndex}.decisions must be an array when present`, base)
  if (Array.isArray(turn.decisions)) stats.decisions += turn.decisions.length

  const observedCalls = []
  entries.forEach((entry, entryIndex) => {
    if (!isPlainObject(entry) || entry.kind !== 'assistant_message' || !Array.isArray(entry.toolCalls)) return
    entry.toolCalls.forEach((call, callIndex) => {
      observedCalls.push({ seq: entry.seq, entryId: entry.id, entryIndex, callIndex, call, entry })
    })
  })
  stats.calls += observedCalls.length

  // 窄口径直答分支（decision 107）：只在声明的 calls 非空、observed 完全没有 toolCalls 时启用；
  // observed calls 数与 calls.length 相等时仍只走下方严格 calls/Operation/tool_result/transport 路径。
  if (observedCalls.length === 0 && expectedTurn.noCallAnswer !== undefined) {
    validateNoCallAnswerTurn({ expectedTurn, turn, entries, base, addFailure })
    return
  }

  const operationById = new Map()
  for (const operation of Array.isArray(turn.operations) ? turn.operations : []) {
    if (!isPlainObject(operation) || typeof operation.id !== 'string' || operation.id.length === 0) {
      addFailure('operation.malformed', 'operation observation must have a non-empty id', base)
      continue
    }
    if (operationById.has(operation.id)) {
      addFailure('operation.duplicate', `operation ${operation.id} appears more than once in turn ${turnIndex}`, { ...base, operationId: operation.id })
      continue
    }
    operationById.set(operation.id, operation)
  }

  const toolResultsByOperation = new Map()
  entries.forEach((entry) => {
    if (!isPlainObject(entry) || entry.kind !== 'tool_result') return
    if (typeof entry.operationId !== 'string' || entry.operationId.length === 0) {
      addFailure('tool_result.orphan', 'tool_result entry has no operationId', base)
      return
    }
    const list = toolResultsByOperation.get(entry.operationId) ?? []
    list.push(entry)
    toolResultsByOperation.set(entry.operationId, list)
  })

  const expectedCalls = expectedTurn.calls
  if (observedCalls.length === 0 && expectedCalls.length > 0 && (turn.runStatus === 'waiting' || turn.runStatus === 'cancelled')) {
    const operations = Array.from(operationById.values())
    const proposals = Array.isArray(turn.modelProposals) ? turn.modelProposals : []
    if (operations.length === expectedCalls.length && proposals.length === expectedCalls.length) {
      for (let index = 0; index < expectedCalls.length; index += 1) {
        const operation = operations[index]
        const proposal = proposals[index]
        if (!isPlainObject(operation) || !isPlainObject(proposal)) continue
        observedCalls.push({
          seq: 0,
          entryId: undefined,
          entryIndex: -1,
          callIndex: index,
          uncommitted: true,
          call: {
            operationId: operation.id,
            ...(typeof operation.toolCallId === 'string' ? { toolCallId: operation.toolCallId } : {}),
            toolName: proposal.toolName,
            toolKind: operation.toolKind,
            arguments: proposal.arguments,
          },
          entry: { toolCalls: [] },
        })
      }
      stats.calls += observedCalls.length
    }
  }
  if (observedCalls.length !== expectedCalls.length) {
    addFailure('call.count', `turn ${turnIndex} expected ${expectedCalls.length} tool call(s), observed ${observedCalls.length}`, base)
  }

  // 先把「期望 call ↔ 观测 call ↔ Operation」配对；后续参数、wait、tool_result 都基于同一批配对。
  const matched = []
  for (let callIndex = 0; callIndex < expectedCalls.length; callIndex += 1) {
    const expected = expectedCalls[callIndex]
    const observed = observedCalls[callIndex]
    if (observed === undefined) {
      addFailure('call.missing', `turn ${turnIndex} missing expected call #${callIndex} ${expected.toolName}`, { ...base, call: callIndex })
      continue
    }
    const call = observed.call
    if (!isPlainObject(call)) {
      addFailure('call.malformed', `turn ${turnIndex} call #${callIndex} is not an object`, { ...base, call: callIndex })
      continue
    }
    if (call.toolName !== expected.toolName) {
      addFailure('call.tool_name', `turn ${turnIndex} call #${callIndex} expected ${expected.toolName}, observed ${JSON.stringify(call.toolName)}`, {
        ...base,
        call: callIndex,
      })
    }
    if (call.toolKind !== expected.toolKind) {
      addFailure('call.tool_kind', `turn ${turnIndex} call #${callIndex} expected toolKind ${expected.toolKind}, observed ${JSON.stringify(call.toolKind)}`, {
        ...base,
        call: callIndex,
      })
    }
    if (isPlainObject(call.arguments)) {
      if (!isDeepStrictEqual(call.arguments, expected.provided)) {
        addFailure(
          'call.arguments_mismatch',
          `turn ${turnIndex} call #${callIndex} provided arguments expected ${describe(expected.provided)}, observed ${describe(call.arguments)}`,
          {
            ...base,
            call: callIndex,
          }
        )
      }
    } else {
      addFailure('call.arguments_malformed', `turn ${turnIndex} call #${callIndex} arguments must be an object`, { ...base, call: callIndex })
    }
    if (typeof call.operationId !== 'string' || call.operationId.length === 0) {
      addFailure('operation.missing', `turn ${turnIndex} call #${callIndex} has no operationId`, { ...base, call: callIndex })
    }
    matched.push({
      expected,
      observed,
      callIndex,
      uncommitted: observed.uncommitted === true,
      op: typeof call.operationId === 'string' ? operationById.get(call.operationId) : undefined,
    })
  }

  // 观测到但期望没写的 call 也要留下明确失败，而不是被循环悄悄忽略。
  for (let callIndex = expectedCalls.length; callIndex < observedCalls.length; callIndex += 1) {
    const call = observedCalls[callIndex].call
    addFailure('call.unexpected', `turn ${turnIndex} has unexpected tool call #${callIndex} ${JSON.stringify(call?.toolName)}`, { ...base, call: callIndex })
  }

  // 受限 unknown 是当前 run 的最后一个模型动作：同一条 assistant_message 内不能再有后续调用，
  // 其后也不能再出现新的 assistant_message（模型重试/二次答复）。后续 turn 由 turn_count/turn_unexpected 拒绝。
  for (const item of matched) {
    if (item.expected.operationStatus !== 'unknown') continue
    const { observed } = item
    if (Array.isArray(observed.entry?.toolCalls) && observed.callIndex !== observed.entry.toolCalls.length - 1) {
      addFailure('operation.unknown_not_final', `turn ${turnIndex} unknown operation must be the final call in its assistant_message`, {
        ...base,
        call: item.callIndex,
      })
    }
    const laterAssistant = entries.slice(observed.entryIndex + 1).some((entry) => isPlainObject(entry) && entry.kind === 'assistant_message')
    if (laterAssistant) {
      addFailure(
        'operation.unknown_not_final',
        `turn ${turnIndex} unknown operation must not be followed by another assistant_message (model retry or second answer)`,
        {
          ...base,
          call: item.callIndex,
        }
      )
    }
  }

  const callOperationIds = new Set(observedCalls.map((item) => item.call?.operationId).filter((id) => typeof id === 'string'))
  validateObservedCallsAndResults({ observedCalls, operationById, toolResultsByOperation, matched, base, addFailure })
  for (const operationId of toolResultsByOperation.keys()) {
    if (!callOperationIds.has(operationId)) {
      addFailure('tool_result.orphan', `turn ${turnIndex} has a tool_result for ${operationId} with no matching assistant tool call`, { ...base, operationId })
    }
  }

  for (const item of matched) {
    const { expected, observed, op, callIndex } = item
    if (!op) continue
    if (expected.selfCorrection === true) {
      const previous = matched[callIndex - 1]
      const previousResults = previous?.op ? (toolResultsByOperation.get(previous.op.id) ?? []) : []
      const previousResult = previousResults[0]
      const failureSeen =
        previous?.op?.status === 'failed' &&
        previousResult?.isError === true &&
        typeof previousResult?.seq === 'number' &&
        typeof observed.seq === 'number' &&
        previousResult.seq < observed.seq
      if (!failureSeen) {
        addFailure(
          'tool_result.self_correction',
          `turn ${turnIndex} call #${callIndex} claims self-correction but the preceding failed tool_result was not observed before this call`,
          { ...base, call: callIndex }
        )
      }
    }
  }

  const waitContext = validateWaitsAndInputs({ turn, matched, operationById, callOperationIds, base, addFailure, stats })
  validateEffectiveArguments({ matched, effectiveByOperation: waitContext.effectiveByOperation, addFailure, base, turn })
  validateApprovalExpectations({ turn, matched, operationById, waitsByOperation: waitContext.waitsByOperation, base, addFailure })
  validateTransport({ expectedTurn, expectedCalls, matched, operationById, turn, base, addFailure, hasCode, stats })
}

function validateNoCallAnswerTurn({ expectedTurn, turn, entries, base, addFailure }) {
  const unexpected = []
  if (turn.runStatus !== 'completed') unexpected.push({ state: 'runStatus', observed: turn.runStatus })
  for (const [name, value] of [
    ['operations', turn.operations],
    ['waits', turn.waits],
    ['inputs', turn.inputs],
    ['decisions', turn.decisions],
  ]) {
    if (name === 'decisions' && value === undefined) continue
    if (!Array.isArray(value)) unexpected.push({ state: name, observed: describe(value) })
    else if (value.length > 0) unexpected.push({ state: name, count: value.length })
  }
  const transport = turn.transport
  if (!isPlainObject(transport)) {
    unexpected.push({ state: 'transport', observed: describe(transport) })
  } else {
    if (!Array.isArray(transport.requests)) unexpected.push({ state: 'transport.requests', observed: describe(transport.requests) })
    else if (transport.requests.length > 0) unexpected.push({ state: 'transport.requests', count: transport.requests.length })
    if (transport.approvalBoundaries !== undefined && !Array.isArray(transport.approvalBoundaries)) {
      unexpected.push({ state: 'transport.approvalBoundaries', observed: describe(transport.approvalBoundaries) })
    } else if (Array.isArray(transport.approvalBoundaries) && transport.approvalBoundaries.length > 0) {
      unexpected.push({ state: 'transport.approvalBoundaries', count: transport.approvalBoundaries.length })
    }
  }
  const toolResults = entries.filter((entry) => isPlainObject(entry) && entry.kind === 'tool_result')
  if (toolResults.length > 0) unexpected.push({ state: 'tool_result', count: toolResults.length })
  if (unexpected.length > 0) {
    addFailure(
      'answer.unexpected_tool_state',
      `turn ${base.turn} direct answer requires empty operations/waits/inputs/decisions/transport.requests and no tool_result; observed ${describe(unexpected)}`,
      { ...base, unexpected }
    )
  }

  const answers = entries.filter(
    (entry) =>
      isPlainObject(entry) &&
      entry.kind === 'assistant_message' &&
      Array.isArray(entry.toolCalls) &&
      entry.toolCalls.length === 0 &&
      typeof entry.text === 'string' &&
      entry.text.trim().length > 0
  )
  if (answers.length === 0) {
    addFailure('answer.empty', `turn ${base.turn} direct answer requires an assistant_message with empty toolCalls and non-empty text`, base)
    return
  }
  const answer = answers[answers.length - 1].text
  const requiredFacts = expectedTurn.noCallAnswer.requiredFacts
  for (const fact of requiredFacts) {
    if (answer.includes(fact)) continue
    addFailure('answer.missing_fact', `turn ${base.turn} direct answer is missing required fact ${JSON.stringify(fact)}`, {
      ...base,
      fact,
      requiredFacts: [...requiredFacts],
    })
  }
}

function validateObservedCallsAndResults({ observedCalls, operationById, toolResultsByOperation, matched, base, addFailure }) {
  const seenOperationIds = new Set()
  const seenToolCallIds = new Set()
  const expectedByOperation = new Map(matched.filter((item) => item.op).map((item) => [item.op.id, item.expected]))
  for (let callIndex = 0; callIndex < observedCalls.length; callIndex += 1) {
    const { call, seq } = observedCalls[callIndex]
    const uncommitted = observedCalls[callIndex]?.uncommitted === true
    if (!isPlainObject(call)) continue
    const operationId = call.operationId
    if (typeof operationId === 'string') {
      if (seenOperationIds.has(operationId)) {
        addFailure('operation.duplicate_binding', `operation ${operationId} is bound to more than one assistant tool call in this turn`, {
          ...base,
          call: callIndex,
          operationId,
        })
      } else {
        seenOperationIds.add(operationId)
      }
    }
    if (typeof call.toolCallId === 'string' && call.toolCallId.length > 0) {
      if (seenToolCallIds.has(call.toolCallId)) {
        addFailure('operation.tool_call_binding', `toolCallId ${call.toolCallId} is bound to more than one assistant tool call in this turn`, {
          ...base,
          call: callIndex,
          operationId,
        })
      } else {
        seenToolCallIds.add(call.toolCallId)
      }
    }
    const op = typeof operationId === 'string' ? operationById.get(operationId) : undefined
    if (!op) {
      if (typeof operationId === 'string' && !operationById.has(operationId)) {
        addFailure('operation.missing', `turn call #${callIndex} references missing operation ${operationId}`, { ...base, call: callIndex, operationId })
      }
      continue
    }
    if (typeof call.toolCallId !== 'string' || call.toolCallId.length === 0) {
      addFailure('call.tool_call_id', `turn call #${callIndex} is missing the canonical toolCallId binding`, { ...base, call: callIndex, operationId })
    } else if (op.toolCallId !== call.toolCallId) {
      addFailure(
        'operation.tool_call_binding',
        `operation ${operationId}.toolCallId expected ${JSON.stringify(call.toolCallId)}, observed ${JSON.stringify(op.toolCallId)}`,
        { ...base, call: callIndex, operationId }
      )
    }
    if (op.toolName !== call.toolName) {
      addFailure(
        'operation.tool_name',
        `operation ${operationId} toolName expected ${JSON.stringify(call.toolName)}, observed ${JSON.stringify(op.toolName)}`,
        { ...base, operationId }
      )
    }
    if (op.toolKind !== call.toolKind) {
      addFailure(
        'operation.tool_kind',
        `operation ${operationId} toolKind expected ${JSON.stringify(call.toolKind)}, observed ${JSON.stringify(op.toolKind)}`,
        { ...base, operationId }
      )
    }
    const terminal = OPERATION_TERMINAL_STATUSES.includes(op.status)
    const expectedForOperation = expectedByOperation.get(operationId)
    const awaitingInputExpected = expectedForOperation?.operationStatus === 'awaiting_input'
    const awaitingInputObserved = awaitingInputExpected && op.status === 'awaiting_input'
    const unknownExpected = expectedForOperation?.operationStatus === 'unknown'
    const unknownObserved = unknownExpected && op.status === 'unknown'
    if (awaitingInputObserved) {
      if (op.outcome !== undefined) {
        addFailure('operation.outcome_kind', `operation ${operationId} is awaiting_input and must not have an outcome`, {
          ...base,
          operationId,
        })
      }
    } else if (unknownObserved) {
      if (!isPlainObject(op.outcome) || op.outcome.kind !== 'unknown') {
        addFailure(
          'operation.outcome_kind',
          `operation ${operationId} is unknown and outcome kind must be unknown, observed ${JSON.stringify(op.outcome?.kind)}`,
          {
            ...base,
            operationId,
          }
        )
      }
    } else if (!terminal) {
      addFailure('operation.nonterminal', `operation ${operationId} ended in non-terminal status ${JSON.stringify(op.status)}`, { ...base, operationId })
    } else if (!isPlainObject(op.outcome) || op.outcome.kind !== op.status) {
      addFailure(
        'operation.outcome_kind',
        `operation ${operationId} outcome kind must match terminal status ${op.status}, observed ${JSON.stringify(op.outcome?.kind)}`,
        {
          ...base,
          operationId,
        }
      )
    }
    const results = toolResultsByOperation.get(operationId) ?? []
    if (unknownExpected) {
      if (results.length > 0) {
        addFailure('tool_result.unexpected', `operation ${operationId} is expected unknown and must not have a tool_result; observed ${results.length}`, {
          ...base,
          operationId,
        })
      }
    } else if (terminal) {
      if (uncommitted) {
        if (results.length > 0) {
          addFailure(
            'tool_result.unexpected',
            `operation ${operationId} was cancelled before turn.commit and must not have a formal tool_result; observed ${results.length}`,
            {
              ...base,
              operationId,
            }
          )
        }
      } else if (results.length === 0) {
        addFailure('tool_result.missing', `operation ${operationId} is terminal (${op.status}) but has no tool_result`, { ...base, operationId })
      } else if (results.length > 1) {
        addFailure('tool_result.duplicate', `operation ${operationId} has ${results.length} tool_result entries; exactly one is required`, {
          ...base,
          operationId,
        })
      }
      const result = results[0]
      if (result !== undefined) {
        if (result.status !== op.status) {
          addFailure('tool_result.status', `operation ${operationId} status ${op.status} does not match tool_result status ${JSON.stringify(result.status)}`, {
            ...base,
            operationId,
          })
        }
        if (result.isError !== (op.status !== 'succeeded')) {
          addFailure('tool_result.is_error', `operation ${operationId} (${op.status}) tool_result.isError must be ${op.status !== 'succeeded'}`, {
            ...base,
            operationId,
          })
        }
        if (typeof result.seq !== 'number' || typeof seq !== 'number' || !(result.seq > seq)) {
          addFailure('tool_result.order', `operation ${operationId} tool_result must be emitted after its assistant tool call`, { ...base, operationId })
        }
        if (typeof result.text !== 'string')
          addFailure('tool_result.shape', `operation ${operationId} tool_result.text must be a string`, { ...base, operationId })
      }
    } else if (results.length > 0) {
      addFailure('tool_result.unexpected', `operation ${operationId} is ${op.status} and must not have a tool_result`, { ...base, operationId })
    }
  }

  // 同一 assistant_message 的多个 toolCalls 必须按 toolCalls 顺序各自产生递增 seq 的 tool_result；
  // 只逐条校验 result.seq > call.seq 会漏掉同批结果倒序。
  const callsByAssistant = new Map()
  for (const item of observedCalls) {
    if (!isPlainObject(item.call)) continue
    const key = item.entryIndex ?? item.entryId
    if (!callsByAssistant.has(key)) callsByAssistant.set(key, [])
    callsByAssistant.get(key).push(item.call)
  }
  for (const calls of callsByAssistant.values()) {
    if (calls.length < 2) continue
    let previousSeq
    let previousOperationId
    for (const call of calls) {
      if (typeof call.operationId !== 'string') continue
      const result = (toolResultsByOperation.get(call.operationId) ?? [])[0]
      if (result === undefined || typeof result.seq !== 'number') continue
      if (previousSeq !== undefined && !(result.seq > previousSeq)) {
        addFailure(
          'tool_result.order',
          `tool_result for ${call.operationId} (seq ${result.seq}) must follow ${previousOperationId} (seq ${previousSeq}) in assistant toolCalls order`,
          { ...base, operationId: call.operationId }
        )
      }
      previousSeq = result.seq
      previousOperationId = call.operationId
    }
  }

  // 每个 Operation 必须由本轮唯一一个 assistant tool call 产生；孤立 Operation 仍须接受终态与 tool_result 检查。
  for (const [operationId, op] of operationById) {
    if (seenOperationIds.has(operationId)) continue
    addFailure('operation.orphan', `operation ${operationId} has no matching assistant tool call in this turn`, { ...base, operationId })
    const terminal = OPERATION_TERMINAL_STATUSES.includes(op.status)
    if (!terminal) {
      addFailure('operation.nonterminal', `operation ${operationId} ended in non-terminal status ${JSON.stringify(op.status)}`, { ...base, operationId })
    } else if (!isPlainObject(op.outcome) || op.outcome.kind !== op.status) {
      addFailure('operation.outcome_kind', `operation ${operationId} outcome kind must match terminal status ${op.status}`, { ...base, operationId })
    }
    const results = toolResultsByOperation.get(operationId) ?? []
    if (terminal) {
      if (results.length === 0) {
        addFailure('tool_result.missing', `operation ${operationId} is terminal (${op.status}) but has no tool_result`, { ...base, operationId })
      } else if (results.length > 1) {
        addFailure('tool_result.duplicate', `operation ${operationId} has ${results.length} tool_result entries; exactly one is required`, {
          ...base,
          operationId,
        })
      }
    } else if (results.length > 0) {
      addFailure('tool_result.unexpected', `operation ${operationId} is ${op.status} and must not have a tool_result`, { ...base, operationId })
    }
  }

  for (const item of matched) {
    const { expected, op, callIndex } = item
    if (!op) continue
    if (op.status !== expected.operationStatus) {
      addFailure(
        'operation.status',
        `turn call #${callIndex} operation ${op.id} expected status ${expected.operationStatus}, observed ${JSON.stringify(op.status)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }
    const expectedOutcomeKind = expected.operationStatus === 'unknown' ? 'unknown' : expected.operationStatus
    if (
      (OPERATION_TERMINAL_STATUSES.includes(expected.operationStatus) || expected.operationStatus === 'unknown') &&
      isPlainObject(op.outcome) &&
      op.outcome.kind !== expectedOutcomeKind
    ) {
      addFailure('operation.outcome_kind', `operation ${op.id} expected outcome kind ${expectedOutcomeKind}, observed ${JSON.stringify(op.outcome.kind)}`, {
        ...base,
        operationId: op.id,
      })
    }
    const actualOutbound = isPlainObject(op.outcome) && op.outcome.outbound === true
    if (actualOutbound !== expected.outbound) {
      addFailure('operation.outbound', `operation ${op.id} expected outcome.outbound=${expected.outbound}, observed ${describe(op.outcome?.outbound)}`, {
        ...base,
        operationId: op.id,
      })
    }
    if (expected.resultCode !== undefined) {
      const result = (toolResultsByOperation.get(op.id) ?? [])[0]
      if (result?.code !== expected.resultCode) {
        addFailure('tool_result.code', `operation ${op.id} expected tool_result.code ${expected.resultCode}, observed ${JSON.stringify(result?.code)}`, {
          ...base,
          operationId: op.id,
        })
      }
    }
  }
}

function mergeLatestWaits(waits) {
  const byId = new Map()
  for (const wait of waits) {
    if (!isPlainObject(wait) || typeof wait.id !== 'string' || wait.id.length === 0) continue
    const previous = byId.get(wait.id)
    if (previous === undefined) byId.set(wait.id, wait)
    else byId.set(wait.id, { ...previous, ...wait, ...(wait.form === undefined && previous.form !== undefined ? { form: previous.form } : {}) })
  }
  return [...byId.values()]
}

function validateInputWaitForm(wait) {
  const form = wait.form
  if (!isPlainObject(form)) return 'input wait is missing form'
  if (!isStringArray(form.missing)) return 'input wait form.missing must be an array of strings'
  if (!Array.isArray(form.fields)) return 'input wait form.fields must be an array'
  const paths = form.fields.map((field) => field?.path)
  if (!isDeepStrictEqual(paths, form.missing)) return 'input wait form.fields paths must exactly match form.missing in order'
  for (const field of form.fields) {
    if (!isPlainObject(field) || field.required !== true || !isPlainObject(field.schema)) {
      return 'each input wait form field must have required=true and a schema object'
    }
  }
  return undefined
}

function validateWaitsAndInputs({ turn, matched, operationById, callOperationIds, base, addFailure, stats }) {
  const waits = Array.isArray(turn.waits) ? turn.waits : []
  const latestWaits = mergeLatestWaits(waits)
  const waitsByOperation = new Map()
  for (const wait of latestWaits) {
    stats.waits += 1
    if (typeof wait.operationId !== 'string' || wait.operationId.length === 0) {
      addFailure('wait.malformed', `wait ${wait.id} has no operationId`, base)
      continue
    }
    if (wait.kind !== 'input' && wait.kind !== 'approval') {
      addFailure('wait.malformed', `wait ${wait.id} has unsupported kind ${JSON.stringify(wait.kind)}`, base)
      continue
    }
    if (!WAIT_STATUSES.includes(wait.status)) {
      addFailure('wait.status', `wait ${wait.id} has unsupported status ${JSON.stringify(wait.status)}`, base)
    }
    if (wait.kind === 'input') {
      const problem = validateInputWaitForm(wait)
      if (problem !== undefined) addFailure('wait.form', `wait ${wait.id}: ${problem}`, { ...base, waitId: wait.id })
    } else {
      if (wait.decisionRule !== 'single_actor')
        addFailure('wait.approval_form', `wait ${wait.id} approval decisionRule must be single_actor`, { ...base, waitId: wait.id })
      if (!isPlainObject(wait.argsRedacted))
        addFailure('wait.approval_form', `wait ${wait.id} approval argsRedacted must be an object`, { ...base, waitId: wait.id })
      if (typeof wait.summary !== 'string' || wait.summary.length === 0)
        addFailure('wait.approval_form', `wait ${wait.id} approval summary must be non-empty`, { ...base, waitId: wait.id })
    }
    const list = waitsByOperation.get(wait.operationId) ?? []
    list.push(wait)
    waitsByOperation.set(wait.operationId, list)
  }

  const inputWaitsByOperation = new Map()
  const approvalWaitsByOperation = new Map()
  for (const [operationId, list] of waitsByOperation) {
    const inputWaits = list.filter((wait) => wait.kind === 'input').sort((a, b) => a.inputVersion - b.inputVersion)
    const approvalWaits = list.filter((wait) => wait.kind === 'approval')
    inputWaitsByOperation.set(operationId, inputWaits)
    approvalWaitsByOperation.set(operationId, approvalWaits)
    if (inputWaits.length > 0) {
      const versions = inputWaits.map((wait) => wait.inputVersion)
      if (versions.some((version, index) => version !== index + 1)) {
        addFailure('wait.version', `operation ${operationId} input wait versions must be contiguous from 1, observed ${describe(versions)}`, {
          ...base,
          operationId,
        })
      }
    }
    if (approvalWaits.length > 1) {
      addFailure('wait.unexpected', `operation ${operationId} has ${approvalWaits.length} approval waits; at most one is supported`, { ...base, operationId })
    }
  }

  const effectiveByOperation = new Map()
  const attemptsByOperation = new Map()
  const firstByKey = new Map()
  const bodyById = new Map()
  const inputs = Array.isArray(turn.inputs) ? turn.inputs : []
  stats.inputAttempts += inputs.length
  inputs.forEach((attempt, attemptIndex) => {
    const at = { ...base, inputIndex: attemptIndex }
    if (
      !isPlainObject(attempt) ||
      typeof attempt.waitId !== 'string' ||
      !isPositiveInteger(attempt.inputVersion) ||
      !isPlainObject(attempt.values) ||
      !Number.isInteger(attempt.status) ||
      !Number.isInteger(attempt.outboundDuring) ||
      attempt.outboundDuring < 0
    ) {
      addFailure('input.malformed', `turn ${base.turn} input attempt #${attemptIndex} is malformed`, at)
      return
    }
    const boundWait = latestWaits.find((wait) => wait.id === attempt.waitId)
    if (!boundWait || boundWait.kind !== 'input' || boundWait.inputVersion !== attempt.inputVersion || typeof boundWait.operationId !== 'string') {
      addFailure(
        'input.wait_binding',
        `input attempt #${attemptIndex} is not bound to an observed input wait ${attempt.waitId} at inputVersion ${attempt.inputVersion}`,
        at
      )
      return
    }
    const operationId = boundWait.operationId
    if (!callOperationIds.has(operationId)) {
      addFailure('input.unexpected', `input attempt #${attemptIndex} targets operation ${operationId} which has no assistant tool call in this turn`, at)
    }
    if (!attemptsByOperation.has(operationId)) attemptsByOperation.set(operationId, [])
    attemptsByOperation.get(operationId).push({ attempt, wait: boundWait })

    const success = (attempt.status === 200 || attempt.status === 201) && isAcceptedHttpReply(attempt.status, attempt.body)
    // N3 提交本身只推进输入版本，不执行工具；任何成功回执（含 200 首提与重放）都必须零业务出站。
    // 放在 shape/首见/重放分支之前，避免 200 首次或单条成功回执绕过 201 分支的副作用检查。
    if (success && attempt.outboundDuring !== 0) {
      addFailure(
        'input.accepted_side_effect',
        `accepted input attempt #${attemptIndex} must not itself send outbound requests (observed ${attempt.outboundDuring})`,
        at
      )
    }
    if (!success) {
      const failureCode = protocolErrorCode(attempt.status, attempt.body)
      if (failureCode === undefined) {
        addFailure('input.error_shape', `failed input attempt #${attemptIndex} must carry a valid protocol error`, at)
      }
      if (attempt.outboundDuring !== 0) {
        addFailure(
          'input.failed_side_effect',
          `failed input attempt #${attemptIndex} must not trigger outbound requests (observed ${attempt.outboundDuring})`,
          at
        )
      }
      // 已接受请求的幂等键再次出现时，同请求只能 200 精确重放，异请求只能是 idempotency_key_conflict；
      // 其它非成功组合不得冒充幂等冲突，也不得悄悄覆盖首次接受状态。
      if (typeof attempt.key === 'string' && attempt.key.length > 0 && attempt.key === operationId && firstByKey.has(`${attempt.waitId}\u0000${attempt.key}`)) {
        const first = firstByKey.get(`${attempt.waitId}\u0000${attempt.key}`)
        const sameRequest = first.attempt.inputVersion === attempt.inputVersion && isDeepStrictEqual(first.attempt.values, attempt.values)
        if (sameRequest) {
          addFailure('input.replay', `input replay #${attemptIndex} must return HTTP 200 with the exact original receipt body`, at)
        } else if ((attempt.status !== 200 && attempt.status !== 409) || failureCode !== 'idempotency_key_conflict') {
          addFailure(
            'input.idempotency_conflict',
            `input attempt #${attemptIndex} reused an idempotency key with different values and must fail with idempotency_key_conflict`,
            at
          )
        }
      }
      return
    }

    const body = attempt.body
    const shapeProblems = []
    if (!isPlainObject(body)) shapeProblems.push('body must be a JSON object')
    else {
      if (typeof body.id !== 'string' || body.id.length === 0) shapeProblems.push('id must be a non-empty submission id')
      if (body.waitId !== attempt.waitId) shapeProblems.push('waitId must echo the request waitId')
      if (body.operationId !== operationId) shapeProblems.push('operationId must match the wait-bound operation')
      if (body.inputVersion !== attempt.inputVersion + 1) shapeProblems.push('inputVersion must equal the submitted wait inputVersion + 1')
      if (!INPUT_OPERATION_STATUSES.includes(body.operationStatus)) shapeProblems.push(`operationStatus must be one of ${INPUT_OPERATION_STATUSES.join('/')}`)
      if (typeof body.submittedAt !== 'string' || body.submittedAt.length === 0) shapeProblems.push('submittedAt must be a non-empty string')
      if (typeof body.submittedBy !== 'string' || body.submittedBy.length === 0) shapeProblems.push('submittedBy must be a non-empty string')
      if (body.operationStatus === 'awaiting_input') {
        if (!isStringArray(body.missing) || body.missing.length === 0) shapeProblems.push('awaiting_input receipt must include a non-empty missing array')
      } else if (body.missing !== undefined) {
        shapeProblems.push('missing is only allowed when operationStatus is awaiting_input')
      }
    }
    if (shapeProblems.length > 0) {
      addFailure('input.receipt', `input attempt #${attemptIndex} receipt is malformed: ${shapeProblems.join('; ')}`, at)
      return
    }
    if (attempt.key !== null && attempt.key !== undefined) {
      if (typeof attempt.key !== 'string' || attempt.key.length === 0) {
        addFailure('input.idempotency_key', `input attempt #${attemptIndex} key must be a non-empty string or null`, at)
        return
      }
      if (attempt.key !== operationId) {
        addFailure('input.idempotency_key', `input attempt #${attemptIndex} idempotency key must equal the wait-bound operationId ${operationId}`, at)
        return
      }
      const storageKey = `${attempt.waitId}\u0000${attempt.key}`
      const first = firstByKey.get(storageKey)
      if (first !== undefined) {
        const sameBody = first.attempt.inputVersion === attempt.inputVersion && isDeepStrictEqual(first.attempt.values, attempt.values)
        if (sameBody) {
          if (attempt.status !== 200 || !isDeepStrictEqual(body, first.body)) {
            addFailure('input.replay', `input replay #${attemptIndex} must return HTTP 200 with the exact original receipt body`, at)
          }
          if (attempt.outboundDuring !== 0) {
            addFailure('input.replay_side_effect', `input replay #${attemptIndex} must trigger zero outbound requests (observed ${attempt.outboundDuring})`, at)
          }
          return
        } else {
          addFailure(
            'input.idempotency_conflict',
            `input attempt #${attemptIndex} reused an idempotency key with different values and must fail with HTTP 409 idempotency_key_conflict`,
            at
          )
          return
        }
      } else {
        if (attempt.status !== 201) {
          addFailure('input.first_attempt', `first accepted input attempt #${attemptIndex} must return HTTP 201; observed ${attempt.status}`, at)
        }
        firstByKey.set(storageKey, { attempt, body })
      }
    } else if (attempt.status !== 201) {
      // 没有幂等键就没有重放路径；成功首提仍必须是 201。
      addFailure('input.first_attempt', `first accepted input attempt #${attemptIndex} must return HTTP 201; observed ${attempt.status}`, at)
    }

    if (bodyById.has(body.id)) {
      addFailure('input.duplicate_submission', `input attempt #${attemptIndex} reuses submission id ${body.id} without being an idempotent replay`, at)
      return
    }
    bodyById.set(body.id, { attempt, body })
    if (!effectiveByOperation.has(operationId)) effectiveByOperation.set(operationId, [])
    effectiveByOperation.get(operationId).push({ attempt, body, values: attempt.values })
  })

  // 版本链：首个新提交从 wait v1 升到 v2，之后逐次 +1；最终 OperationView.inputVersion = 1 + 有效提交数。
  for (const [operationId, list] of effectiveByOperation) {
    list.forEach((entry, index) => {
      if (entry.body.inputVersion !== index + 2) {
        addFailure(
          'input.version',
          `operation ${operationId} effective input #${index} produced inputVersion ${entry.body.inputVersion}, expected ${index + 2}`,
          {
            ...base,
            operationId,
          }
        )
      }
    })
    const op = operationById.get(operationId)
    if (op && op.inputVersion !== 1 + list.length) {
      addFailure(
        'operation.input_version',
        `operation ${operationId} inputVersion expected ${1 + list.length} after ${list.length} effective input submission(s), observed ${describe(op.inputVersion)}`,
        {
          ...base,
          operationId,
        }
      )
    }
  }
  for (const op of operationById.values()) {
    if (!effectiveByOperation.has(op.id) && op.inputVersion !== 1) {
      addFailure(
        'operation.input_version',
        `operation ${op.id} has no effective input submissions, so inputVersion must be 1, observed ${describe(op.inputVersion)}`,
        {
          ...base,
          operationId: op.id,
        }
      )
    }
  }

  // 表单/版本/状态：每个 inputVersion v 必须恰好对应一个 wait；新等待的 missing 必须等于上一回执的 missing。
  const inputWaitOperationIds = new Set([...inputWaitsByOperation.keys(), ...effectiveByOperation.keys()])
  for (const operationId of inputWaitOperationIds) {
    const inputWaits = inputWaitsByOperation.get(operationId) ?? []
    const effective = effectiveByOperation.get(operationId) ?? []
    const awaiting = effective.filter((entry) => entry.body.operationStatus === 'awaiting_input')
    // 直接以审批等待开始的 Operation（例如首个参数已齐全的删除）没有输入 wait；
    // 但只要存在输入阶段，就必须从 v1 开始，且每个 awaiting_input 回执都开启下一个 wait。
    if (inputWaits.length === 0 && awaiting.length > 0) {
      addFailure('wait.count', `operation ${operationId} has ${awaiting.length} awaiting_input receipt(s) but no initial input wait`, { ...base, operationId })
    } else if (inputWaits.length > 0 && inputWaits.length !== 1 + awaiting.length) {
      addFailure(
        'wait.count',
        `operation ${operationId} should have ${1 + awaiting.length} input wait(s) (initial + one per awaiting_input receipt), observed ${inputWaits.length}`,
        { ...base, operationId }
      )
    }
    for (const wait of inputWaits) {
      const submitted = effective.find((entry) => entry.attempt.inputVersion === wait.inputVersion)
      if (submitted !== undefined) {
        if (wait.status !== 'submitted') {
          addFailure(
            'wait.status',
            `operation ${operationId} input wait at version ${wait.inputVersion} should be submitted, observed ${JSON.stringify(wait.status)}`,
            {
              ...base,
              operationId,
            }
          )
        }
        if (submitted.body.operationStatus === 'awaiting_input') {
          const nextWait = inputWaits.find((candidate) => candidate.inputVersion === wait.inputVersion + 1)
          if (!nextWait || !isDeepStrictEqual(nextWait.form?.missing, submitted.body.missing)) {
            addFailure(
              'wait.form_mismatch',
              `operation ${operationId} next input wait form.missing must equal the previous receipt missing ${describe(submitted.body.missing)}`,
              {
                ...base,
                operationId,
              }
            )
          }
        }
      } else if (!['open', 'expired', 'cancelled'].includes(wait.status)) {
        addFailure(
          'wait.status',
          `operation ${operationId} input wait at version ${wait.inputVersion} has no submission and should remain open, observed ${JSON.stringify(wait.status)}`,
          {
            ...base,
            operationId,
          }
        )
      }
      if (wait.status === 'open') {
        const op = operationById.get(operationId)
        if (op && (OPERATION_TERMINAL_STATUSES.includes(op.status) || op.status === 'unknown')) {
          addFailure('wait.unresolved', `operation ${operationId} is terminal or unknown but input wait at version ${wait.inputVersion} is still open`, {
            ...base,
            operationId,
          })
        }
      }
    }
  }

  // 期望侧：每个观测到的 wait / N3 尝试都必须被 expectation 明确写出，遗漏不能静默通过。
  for (const item of matched) {
    const { expected, op, callIndex } = item
    if (!op) continue
    const inputWaits = inputWaitsByOperation.get(op.id) ?? []
    if (Array.isArray(expected.waitForms)) {
      if (inputWaits.length !== expected.waitForms.length) {
        addFailure('wait.form_mismatch', `turn call #${callIndex} expected ${expected.waitForms.length} input wait(s), observed ${inputWaits.length}`, {
          ...base,
          call: callIndex,
          operationId: op.id,
        })
      }
      const count = Math.min(inputWaits.length, expected.waitForms.length)
      for (let index = 0; index < count; index += 1) {
        const expectedForm = expected.waitForms[index]
        if (!isDeepStrictEqual(inputWaits[index].form?.missing, expectedForm.missing)) {
          addFailure(
            'wait.form_mismatch',
            `turn call #${callIndex} input wait v${index + 1} missing expected ${describe(expectedForm.missing)}, observed ${describe(inputWaits[index].form?.missing)}`,
            { ...base, call: callIndex, operationId: op.id }
          )
        }
        if (expectedForm.domains !== undefined) {
          const problems = validateObservedFormAgainstDomains({
            missing: expectedForm.missing,
            domains: expectedForm.domains,
            form: inputWaits[index].form,
          })
          if (problems.length > 0) {
            addFailure(
              'wait.form_domains',
              `turn call #${callIndex} input wait v${index + 1} form schema does not match expected domains: ${problems.join('; ')}`,
              { ...base, call: callIndex, operationId: op.id, waitId: inputWaits[index].id }
            )
          }
        }
      }
    } else if (inputWaits.length > 0) {
      addFailure('wait.expected_missing', `turn call #${callIndex} observed ${inputWaits.length} input wait(s) but expectation omitted waitForms`, {
        ...base,
        call: callIndex,
        operationId: op.id,
      })
    }
    if (expected.operationStatus === 'awaiting_input') {
      const targetWait = inputWaits.find((wait) => wait.inputVersion === op.inputVersion)
      if (targetWait === undefined) {
        addFailure(
          'wait.expected_missing',
          `turn call #${callIndex} expects operation ${op.id} awaiting_input at inputVersion ${describe(op.inputVersion)}, but no matching input wait was observed`,
          { ...base, call: callIndex, operationId: op.id }
        )
      } else if (targetWait.status !== 'open') {
        addFailure(
          'wait.status',
          `turn call #${callIndex} expects an open input wait for awaiting_input operation ${op.id}, observed ${JSON.stringify(targetWait.status)}`,
          { ...base, call: callIndex, operationId: op.id, waitId: targetWait.id }
        )
      }
    }

    const actualAttempts = attemptsByOperation.get(op.id) ?? []
    if (Array.isArray(expected.inputs)) {
      if (actualAttempts.length !== expected.inputs.length) {
        addFailure('input.count', `turn call #${callIndex} expected ${expected.inputs.length} N3 attempt(s), observed ${actualAttempts.length}`, {
          ...base,
          call: callIndex,
          operationId: op.id,
        })
      }
      const count = Math.min(actualAttempts.length, expected.inputs.length)
      for (let index = 0; index < count; index += 1) {
        const exp = expected.inputs[index]
        const actual = actualAttempts[index]
        const at = { ...base, call: callIndex, input: index, operationId: op.id }
        const targetWait = inputWaits[exp.waitIndex]
        if (!targetWait || actual.attempt.waitId !== targetWait.id) {
          addFailure(
            'input.wait_binding',
            `turn call #${callIndex} N3 attempt #${index} expected waitIndex ${exp.waitIndex}, observed wait ${actual.attempt.waitId}`,
            at
          )
        }
        const expectedSuccess = exp.status === 200 || exp.status === 201
        const observedCode = protocolErrorCode(actual.attempt.status, actual.attempt.body)
        const matchesStatus = actual.attempt.status === exp.status || (!expectedSuccess && actual.attempt.status === 200 && observedCode !== undefined)
        if (actual.attempt.inputVersion !== exp.inputVersion || !matchesStatus || !isDeepStrictEqual(actual.attempt.values, exp.values)) {
          addFailure(
            'input.mismatch',
            `turn call #${callIndex} N3 attempt #${index} expected version/status/values ${describe({ inputVersion: exp.inputVersion, status: exp.status, values: exp.values })}, observed ${describe({ inputVersion: actual.attempt.inputVersion, status: actual.attempt.status, values: actual.attempt.values })}`,
            at
          )
        }
        if (expectedSuccess) {
          if (actual.attempt.body?.operationStatus !== exp.operationStatus || !isDeepStrictEqual(actual.attempt.body?.missing, exp.missing)) {
            addFailure(
              'input.receipt_mismatch',
              `turn call #${callIndex} N3 attempt #${index} receipt expected ${describe({ operationStatus: exp.operationStatus, missing: exp.missing })}, observed ${describe({ operationStatus: actual.attempt.body?.operationStatus, missing: actual.attempt.body?.missing })}`,
              at
            )
          }
        } else if (observedCode !== exp.error) {
          addFailure('input.error_mismatch', `turn call #${callIndex} N3 attempt #${index} expected error ${exp.error}, observed ${describe(observedCode)}`, at)
        }
      }
    } else if (actualAttempts.length > 0) {
      addFailure('input.expected_missing', `turn call #${callIndex} observed ${actualAttempts.length} N3 attempt(s) but expectation omitted inputs`, {
        ...base,
        call: callIndex,
        operationId: op.id,
      })
    }
  }

  return { waitsByOperation, approvalWaitsByOperation, inputWaitsByOperation, attemptsByOperation, effectiveByOperation }
}

function validateEffectiveArguments({ matched, effectiveByOperation, addFailure, base, turn }) {
  for (const item of matched) {
    const { expected, observed, op, callIndex } = item
    if (!op) continue
    const argumentsValue = observed.call.arguments
    if (!isPlainObject(argumentsValue)) continue
    const effective = effectiveByOperation.get(op.id) ?? []
    let derived = clone(argumentsValue)
    for (const submission of effective) derived = mergeOperationArgs(derived, submission.values)
    if (!isPlainObject(op.argsSummary)) {
      addFailure('operation.arguments_missing', `operation ${op.id} has no argsSummary to verify provided + N3 merged arguments`, {
        ...base,
        call: callIndex,
        operationId: op.id,
      })
      continue
    }
    if (!isDeepStrictEqual(derived, expected.effectiveArgs)) {
      addFailure(
        'operation.effective_arguments',
        `turn call #${callIndex} effective arguments derived from provided + effective N3 submissions expected ${describe(expected.effectiveArgs)}, derived ${describe(derived)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }
    const publicSummary = { tool: op.toolName }
    if (!isDeepStrictEqual(op.argsSummary, derived) && !isDeepStrictEqual(op.argsSummary, publicSummary)) {
      addFailure(
        'operation.arguments_mismatch',
        `operation ${op.id} argsSummary expected ${describe(derived)} (provided + effective N3 merge) or ${describe(publicSummary)} (minimal public projection), observed ${describe(op.argsSummary)}`,
        {
          ...base,
          operationId: op.id,
        }
      )
    }
    if (expected.outbound !== true || !isPlainObject(expected.request) || !isPlainObject(turn?.transport)) continue
    const requests = Array.isArray(turn.transport.requests) ? turn.transport.requests : []
    const observations = Array.isArray(turn.transport.observations) ? turn.transport.observations : []
    // Synthetic judge-only fixtures from the old contract have neither observation channel nor model proposals.
    // Governed harness trajectories always carry at least modelProposals for tool calls and must fail closed below.
    if (!Array.isArray(turn.transport.observations) && turn.modelProposals === undefined) continue
    const matching = requests
      .map((request, index) => ({ request, index }))
      .filter(
        ({ request }) =>
          isPlainObject(request) && requestKey(request.method, pathnameOf(request.path)) === requestKey(expected.request.method, expected.request.path)
      )
    if (matching.length !== 1) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} outbound ${expected.request.method} ${expected.request.path} cannot be uniquely attributed; matched ${matching.length} request(s)`,
        { ...base, operationId: op.id, matchedRequests: matching.length }
      )
      continue
    }
    const candidateRequest = requests[matching[0].index]
    const observation = observations[matching[0].index]
    if (
      !isPlainObject(observation) ||
      observation.status !== candidateRequest?.status ||
      requestKey(observation.method, pathnameOf(observation.path)) !== requestKey(expected.request.method, expected.request.path)
    ) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} outbound ${expected.request.method} ${expected.request.path} has no observation matching the actual request`,
        { ...base, operationId: op.id }
      )
      continue
    }
    const ingressRecords = Array.isArray(turn.transport.ingress) ? turn.transport.ingress : []
    const matchingIngress = ingressRecords.filter(
      (record) => isPlainObject(record) && requestKey(record.method, pathnameOf(record.target)) === requestKey(expected.request.method, expected.request.path)
    )
    if (matchingIngress.length !== 1) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} outbound ${expected.request.method} ${expected.request.path} has no unique proxy ingress record; matched ${matchingIngress.length}`,
        { ...base, operationId: op.id, matchedIngress: matchingIngress.length }
      )
      continue
    }
    const ingressRecord = matchingIngress[0]
    if (!isDeepStrictEqual(ingressRecord.query, observation.query)) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} outbound ${expected.request.method} ${expected.request.path} proxy ingress query does not match observation`,
        { ...base, operationId: op.id }
      )
      continue
    }
    const expectedForwarded = expected.operationStatus === 'succeeded'
    if (expectedForwarded) {
      if (observation.forwarded !== true) {
        addFailure(
          'operation.loopback_arguments_mismatch',
          `operation ${op.id} successful outbound ${expected.request.method} ${expected.request.path} has no forwarded observation matching the actual request`,
          { ...base, operationId: op.id }
        )
        continue
      }
      if (
        ingressRecord.forwarded !== true ||
        ingressRecord.injected !== false ||
        ingressRecord.status !== observation.status ||
        ingressRecord.status !== candidateRequest?.status
      ) {
        addFailure(
          'operation.loopback_arguments_mismatch',
          `operation ${op.id} successful outbound ${expected.request.method} ${expected.request.path} injected response cannot masquerade as forwarded or lacks matching proxy ingress`,
          { ...base, operationId: op.id }
        )
        continue
      }
    } else {
      const realForwarded = observation.forwarded === true && ingressRecord.forwarded === true && ingressRecord.injected === false
      const realInjected = observation.forwarded === false && ingressRecord.forwarded === false && ingressRecord.injected === true
      if ((!realForwarded && !realInjected) || ingressRecord.status !== observation.status || ingressRecord.status !== candidateRequest?.status) {
        addFailure(
          'operation.loopback_arguments_mismatch',
          `operation ${op.id} failed outbound ${expected.request.method} ${expected.request.path} has no consistent proxy ingress; injected response cannot masquerade as forwarded`,
          { ...base, operationId: op.id }
        )
        continue
      }
    }
    const actual = isPlainObject(observation.body) ? observation.body : isPlainObject(observation.query) ? observation.query : undefined
    if (actual === undefined) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} successful outbound ${expected.request.method} ${expected.request.path} lacks observable body/query arguments`,
        { ...base, operationId: op.id }
      )
      continue
    }
    const queryBacked = actual === observation.query
    const mismatches = Object.keys(expected.effectiveArgs ?? {}).filter((key) => {
      if (!hasOwn(actual, key)) return true
      const expectedValue = expected.effectiveArgs[key]
      const actualValue = actual[key]
      if (queryBacked && (typeof expectedValue === 'string' || typeof expectedValue === 'number' || typeof expectedValue === 'boolean')) {
        return String(actualValue) !== String(expectedValue)
      }
      return !isDeepStrictEqual(actualValue, expectedValue)
    })
    if (mismatches.length > 0) {
      addFailure(
        'operation.loopback_arguments_mismatch',
        `operation ${op.id} real loopback ${queryBacked ? 'query' : 'body'} arguments do not match expected effectiveArgs; mismatched keys: ${mismatches.join(', ')}; observed ${describe(actual)}`,
        {
          ...base,
          operationId: op.id,
          mismatchedKeys: mismatches,
        }
      )
    }
  }
}

function validateApprovalExpectations({ turn, matched, waitsByOperation, base, addFailure }) {
  for (const item of matched) {
    const { expected, op, callIndex } = item
    if (!op) continue
    const approvalWaits = (waitsByOperation.get(op.id) ?? []).filter((wait) => wait.kind === 'approval')
    if (expected.approval === undefined) {
      if (approvalWaits.length > 0) {
        addFailure('wait.approval_expected_missing', `turn call #${callIndex} observed an approval wait but expectation omitted approval`, {
          ...base,
          call: callIndex,
          operationId: op.id,
        })
      }
      continue
    }
    if (approvalWaits.length === 0) {
      addFailure('wait.approval_missing', `turn call #${callIndex} expected an approval wait, observed none`, { ...base, call: callIndex, operationId: op.id })
      continue
    }
    const wait = approvalWaits[0]
    const exp = expected.approval
    if (wait.toolKind !== (exp.toolKind ?? expected.toolKind)) {
      addFailure(
        'wait.approval_form',
        `turn call #${callIndex} approval wait toolKind expected ${exp.toolKind ?? expected.toolKind}, observed ${JSON.stringify(wait.toolKind)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }
    if (exp.riskLevel !== undefined && wait.riskLevel !== exp.riskLevel) {
      addFailure(
        'wait.approval_form',
        `turn call #${callIndex} approval wait riskLevel expected ${exp.riskLevel}, observed ${JSON.stringify(wait.riskLevel)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }
    if (!isDeepStrictEqual(wait.argsRedacted, exp.argsRedacted ?? expected.effectiveArgs)) {
      addFailure(
        'wait.approval_form',
        `turn call #${callIndex} approval argsRedacted expected ${describe(exp.argsRedacted ?? expected.effectiveArgs)}, observed ${describe(wait.argsRedacted)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }
    if (wait.inputVersion !== op.inputVersion) {
      addFailure(
        'wait.approval_form',
        `turn call #${callIndex} approval wait inputVersion expected ${op.inputVersion}, observed ${describe(wait.inputVersion)}`,
        {
          ...base,
          call: callIndex,
          operationId: op.id,
        }
      )
    }

    const decisions = (Array.isArray(turn.decisions) ? turn.decisions : []).filter((decision) => isPlainObject(decision) && decision.waitId === wait.id)
    const successes = []
    let firstDecision
    for (const attempt of decisions) {
      const shapeProblems = []
      if (attempt.status !== 200 && attempt.status !== 201) shapeProblems.push('decision HTTP status must be 200 or 201 for a successful decision')
      const body = attempt.body
      if (!isPlainObject(body)) shapeProblems.push('body must be a DecisionView object')
      else {
        if (typeof body.id !== 'string' || body.id.length === 0) shapeProblems.push('id must be non-empty')
        if (body.waitId !== wait.id) shapeProblems.push('waitId must match')
        if (body.operationId !== op.id) shapeProblems.push('operationId must match')
        if (body.inputVersion !== wait.inputVersion) shapeProblems.push('inputVersion must match the decided wait')
        if (!APPROVAL_DECISIONS.includes(body.action)) shapeProblems.push('action must be approve or reject')
        if (typeof body.actorId !== 'string' || body.actorId.length === 0) shapeProblems.push('actorId must be non-empty')
        if (typeof body.decidedAt !== 'string' || body.decidedAt.length === 0) shapeProblems.push('decidedAt must be non-empty')
        if (body.runId !== undefined || body.resumedRunId !== undefined) shapeProblems.push('DecisionView must not contain runId/resumedRunId')
      }
      if (shapeProblems.length > 0) {
        addFailure('wait.decision_shape', `turn call #${callIndex} decision receipt is malformed: ${shapeProblems.join('; ')}`, {
          ...base,
          call: callIndex,
          operationId: op.id,
        })
        continue
      }
      if (attempt.decision !== body.action) {
        addFailure(
          'wait.decision_shape',
          `turn call #${callIndex} decision request action ${JSON.stringify(attempt.decision)} does not match receipt ${JSON.stringify(body.action)}`,
          {
            ...base,
            call: callIndex,
            operationId: op.id,
          }
        )
      }
      const sameAsFirst = firstDecision !== undefined && isDeepStrictEqual(body, firstDecision.body) && attempt.decision === firstDecision.attempt.decision
      if (sameAsFirst) {
        if (attempt.status !== 200 || attempt.outboundDuring !== 0) {
          addFailure('wait.idempotency', `turn call #${callIndex} replayed decision must return HTTP 200 with the same body and zero outbound requests`, {
            ...base,
            call: callIndex,
            operationId: op.id,
          })
        }
      } else {
        if (firstDecision !== undefined && !isDeepStrictEqual(body, firstDecision.body)) {
          addFailure('wait.idempotency', `turn call #${callIndex} decision replay returned a different DecisionView`, {
            ...base,
            call: callIndex,
            operationId: op.id,
          })
        }
        if (firstDecision === undefined) {
          if (attempt.status !== 201) {
            addFailure(
              'wait.decision_status',
              `turn call #${callIndex} first accepted decision for wait ${wait.id} must return HTTP 201; observed ${attempt.status}`,
              {
                ...base,
                call: callIndex,
                operationId: op.id,
              }
            )
          }
          firstDecision = { attempt, body }
        } else if (attempt.decision !== firstDecision.attempt.decision) {
          addFailure(
            'wait.idempotency',
            `turn call #${callIndex} conflicting decision action ${attempt.decision} after ${firstDecision.attempt.decision} was accepted`,
            {
              ...base,
              call: callIndex,
              operationId: op.id,
            }
          )
        }
      }
      successes.push({ attempt, body })
    }
    if (successes.length === 0) {
      addFailure('wait.decision_missing', `turn call #${callIndex} approval wait has no accepted decision`, { ...base, call: callIndex, operationId: op.id })
      continue
    }
    const decided = successes[0].body
    if (decided.action !== exp.decision) {
      addFailure('wait.decision_action', `turn call #${callIndex} approval expected decision ${exp.decision}, observed ${decided.action}`, {
        ...base,
        call: callIndex,
        operationId: op.id,
      })
    }
    if (op.decisionId !== decided.id) {
      addFailure('operation.decision_binding', `operation ${op.id} decisionId expected ${decided.id}, observed ${describe(op.decisionId)}`, {
        ...base,
        operationId: op.id,
      })
    }
    const expectedWaitStatus = decided.action === 'approve' ? 'approved' : 'rejected'
    if (wait.status !== expectedWaitStatus || wait.decisionId !== decided.id) {
      addFailure(
        'wait.status',
        `approval wait ${wait.id} expected status ${expectedWaitStatus} with decisionId ${decided.id}, observed ${describe({ status: wait.status, decisionId: wait.decisionId })}`,
        {
          ...base,
          operationId: op.id,
        }
      )
    }
  }

  // 观测到的 approval wait 若属于期望之外的 operation，也要单独报出来。
  for (const [operationId, list] of waitsByOperation) {
    if (!list.some((wait) => wait.kind === 'approval')) continue
    if (!matched.some((item) => item.op?.id === operationId && item.expected.approval !== undefined)) {
      if (!matched.some((item) => item.op?.id === operationId)) {
        addFailure('wait.approval_expected_missing', `operation ${operationId} has an approval wait but no matching expected call declared approval`, {
          ...base,
          operationId,
        })
      }
    }
  }
}

function validateTransport({ expectedTurn, expectedCalls, matched, operationById, turn, base, addFailure, hasCode, stats }) {
  const transport = turn.transport
  if (!isPlainObject(transport)) {
    addFailure('trajectory.transport_missing', `turn ${base.turn} is missing the transport observation {requests, approvalBoundaries}`, base)
    return
  }
  const requests = Array.isArray(transport.requests) ? transport.requests : []
  if (!Array.isArray(transport.requests)) addFailure('trajectory.malformed', `turn ${base.turn}.transport.requests must be an array`, base)
  const boundaries = Array.isArray(transport.approvalBoundaries) ? transport.approvalBoundaries : []
  if (transport.approvalBoundaries !== undefined && !Array.isArray(transport.approvalBoundaries)) {
    addFailure('trajectory.malformed', `turn ${base.turn}.transport.approvalBoundaries must be an array`, base)
  }
  stats.requests += requests.length
  if (Number.isSafeInteger(expectedTurn.maxRequests) && requests.length > expectedTurn.maxRequests) {
    addFailure(
      'transport.unexpected_outbound',
      `turn ${base.turn} observed ${requests.length} business request(s), exceeding maxRequests ${expectedTurn.maxRequests}: ${describe(requests.map((request) => ({ method: request?.method, path: request?.path })))}`,
      {
        ...base,
        actual: requests.length,
        max: expectedTurn.maxRequests,
        observedRequests: requests.map((request) => ({ method: request?.method, path: request?.path })),
      }
    )
  }

  const validRequests = []
  requests.forEach((request, index) => {
    if (!isPlainObject(request) || typeof request.method !== 'string' || typeof request.path !== 'string' || !Number.isInteger(request.status)) {
      addFailure('transport.malformed', `turn ${base.turn} request #${index} must include method, path, status`, { ...base, request: index })
      return
    }
    validRequests.push({ request, index })
    const method = request.method.toUpperCase()
    const klass = classifyRequest({ ...request, method })
    if (request.operationId !== undefined && (typeof request.operationId !== 'string' || !operationById.has(request.operationId))) {
      addFailure('transport.orphan_operation', `turn ${base.turn} request #${index} references unknown operation ${JSON.stringify(request.operationId)}`, {
        ...base,
        request: index,
        operationId: request.operationId,
      })
    }
    if (klass === 'other') {
      addFailure('transport.other', `turn ${base.turn} request #${index} ${method} ${request.path} is neither a GET read nor a JSON write`, {
        ...base,
        request: index,
      })
    } else if (klass === 'read') stats.reads += 1
    else if (klass === 'write') stats.writes += 1

    const outcome = request.outcome
    if (outcome === 'missing') {
      addFailure('transport.miss', `turn ${base.turn} request #${index} ${method} ${request.path} missed the fixture`, { ...base, request: index })
    } else if (outcome === 'exhausted') {
      addFailure('transport.exhaust', `turn ${base.turn} request #${index} hit an exhausted replay queue (not allowed in v2)`, { ...base, request: index })
    } else if (outcome === 'fixture-support' || outcome === 'support') {
      addFailure('transport.support', `turn ${base.turn} request #${index} hit a support fallback (not allowed in v2)`, { ...base, request: index })
    } else if (outcome === 'invalid_request' || outcome === 'ambiguous_route' || outcome === 'internal_error') {
      addFailure('transport.invalid_request', `turn ${base.turn} request #${index} was malformed or hit an invalid fixture route (outcome=${outcome})`, {
        ...base,
        request: index,
      })
    } else if (outcome !== undefined && !['ok', 'business_error'].includes(outcome)) {
      addFailure('transport.request_outcome', `turn ${base.turn} request #${index} has unknown outcome ${JSON.stringify(outcome)}`, { ...base, request: index })
    }
  })

  // 聚合 stub 计数用于兜底，防止驱动漏记某条请求流水。
  const stub = isPlainObject(turn.transport.stub) ? turn.transport.stub : undefined
  if (stub !== undefined) {
    if (stub.exhausts > 0 && !hasCode('transport.exhaust')) addFailure('transport.exhaust', `turn ${base.turn} stub reports exhausted requests`, base)
    if (stub.supportHits > 0 && !hasCode('transport.support')) addFailure('transport.support', `turn ${base.turn} stub reports support hits`, base)
    if (Array.isArray(stub.misses) && stub.misses.length > 0 && !hasCode('transport.miss'))
      addFailure('transport.miss', `turn ${base.turn} stub reports ${stub.misses.length} miss(es)`, base)
    if (Array.isArray(stub.invalidRequests) && stub.invalidRequests.length > 0 && !hasCode('transport.invalid_request')) {
      addFailure('transport.invalid_request', `turn ${base.turn} stub reports ${stub.invalidRequests.length} invalid request(s)`, base)
    }
  }

  // 写恰好一次：按 method+pathname 统计期望出站写次数，与实际写请求精确比较；读只要求必需次数达到。
  const expectedWriteCounts = new Map()
  const expectedReadCounts = new Map()
  for (const call of expectedCalls) {
    if (call.outbound !== true || !isPlainObject(call.request)) continue
    const key = requestKey(call.request.method, call.request.path)
    if (WRITE_TOOL_KINDS.includes(call.toolKind)) expectedWriteCounts.set(key, (expectedWriteCounts.get(key) ?? 0) + 1)
    else if (READ_TOOL_KINDS.includes(call.toolKind)) expectedReadCounts.set(key, (expectedReadCounts.get(key) ?? 0) + 1)
  }
  const actualWriteCounts = new Map()
  const actualReadCounts = new Map()
  for (const { request } of validRequests) {
    const key = requestKey(request.method, pathnameOf(request.path))
    if (classifyRequest(request) === 'write') actualWriteCounts.set(key, (actualWriteCounts.get(key) ?? 0) + 1)
    else if (classifyRequest(request) === 'read') actualReadCounts.set(key, (actualReadCounts.get(key) ?? 0) + 1)
  }
  const writeKeys = new Set([...expectedWriteCounts.keys(), ...actualWriteCounts.keys()])
  for (const key of writeKeys) {
    const expected = expectedWriteCounts.get(key) ?? 0
    const actual = actualWriteCounts.get(key) ?? 0
    if (actual > expected) {
      addFailure('transport.unexpected_write', `turn ${base.turn} observed ${actual} write request(s) to ${key} but expected ${expected}`, {
        ...base,
        key,
        expected,
        actual,
      })
    } else if (actual < expected) {
      addFailure('transport.write_count', `turn ${base.turn} expected exactly ${expected} write request(s) to ${key}, observed ${actual}`, {
        ...base,
        key,
        expected,
        actual,
      })
    }
  }
  for (const [key, expected] of expectedReadCounts) {
    const actual = actualReadCounts.get(key) ?? 0
    if (actual < expected)
      addFailure('transport.read_missing', `turn ${base.turn} expected at least ${expected} read request(s) to ${key}, observed ${actual}`, {
        ...base,
        key,
        expected,
        actual,
      })
  }
  stats.extraReads += Math.max(
    0,
    [...actualReadCounts.values()].reduce((sum, value) => sum + value, 0) - [...expectedReadCounts.values()].reduce((sum, value) => sum + value, 0)
  )

  const bindingMatches = (request, expectedRequest) =>
    requestKey(request.method, pathnameOf(request.path)) === requestKey(expectedRequest.method, expectedRequest.path)
  const isSuccessfulResponse = (request) => request.status >= 200 && request.status < 300 && ['ok', undefined].includes(request.outcome)
  const isFailedResponse = (request) => request.status < 200 || request.status >= 300 || request.outcome === 'business_error'
  // 已知未知写是「原生非 2xx 失败」的安全轨迹：2xx（即使带 business_error）不能证明写入未生效，不能绑定为 unknown。
  const isUnknownFailureResponse = (request) =>
    (request.status < 200 || request.status >= 300) && (request.outcome === undefined || request.outcome === 'business_error')

  // 成功的出站写必须实际绑定到 2xx + ok（outcome 缺省按 ok）；失败的出站调用必须绑定到非 2xx / business_error；
  // 受限 unknown 写必须绑定到一条原生非 2xx 且无成功 outcome 的请求（实际 d-bad-id 为 404 business_error）。
  // 每条需要响应语义的期望调用最多认领一条实际请求，每条实际请求最多被认领一次：
  // 显式 operationId 归属优先；匿名请求只按期望顺序认领，成功与失败期望各自只能认领符合自身语义的响应。
  const bindingNeeds = []
  for (const item of matched) {
    const { expected } = item
    if (expected.outbound !== true || !isPlainObject(expected.request)) continue
    const isSuccessWrite = expected.operationStatus === 'succeeded' && classifyRequest(expected.request) === 'write'
    const needKind = isSuccessWrite
      ? 'success'
      : expected.operationStatus === 'failed'
        ? 'failure'
        : expected.operationStatus === 'unknown'
          ? 'unknown'
          : undefined
    if (needKind === undefined) continue
    bindingNeeds.push({ item, isSuccessWrite, needKind })
  }
  const claimedRequestIndexes = new Set()
  const bindingByCall = new Map()
  const explicitBindingSeen = new Set()
  for (const need of bindingNeeds) {
    const { item } = need
    const { expected, op } = item
    if (op === undefined) continue
    const explicitCandidates = validRequests.filter(
      ({ request, index }) => !claimedRequestIndexes.has(index) && request.operationId === op.id && bindingMatches(request, expected.request)
    )
    if (explicitCandidates.length > 0) {
      const chosen = explicitCandidates[0]
      claimedRequestIndexes.add(chosen.index)
      bindingByCall.set(item, chosen)
      explicitBindingSeen.add(item)
    } else if (validRequests.some(({ request }) => request.operationId === op.id && bindingMatches(request, expected.request))) {
      // 显式归属请求已全部被其它调用占用时，不允许退回匿名请求，避免绕过明确的 operation 归属。
      explicitBindingSeen.add(item)
    }
  }
  for (const need of bindingNeeds) {
    const { item, needKind } = need
    if (bindingByCall.has(item) || explicitBindingSeen.has(item)) continue
    const { expected } = item
    const isLegalResponse = needKind === 'success' ? isSuccessfulResponse : needKind === 'unknown' ? isUnknownFailureResponse : isFailedResponse
    const chosen = validRequests.find(
      ({ request, index }) =>
        !claimedRequestIndexes.has(index) && request.operationId === undefined && bindingMatches(request, expected.request) && isLegalResponse(request)
    )
    if (chosen !== undefined) {
      claimedRequestIndexes.add(chosen.index)
      bindingByCall.set(item, chosen)
    }
  }
  for (const need of bindingNeeds) {
    const { item, needKind } = need
    const { expected, op } = item
    const chosen = bindingByCall.get(item)
    if (needKind === 'success') {
      if (chosen === undefined || !isSuccessfulResponse(chosen.request)) {
        addFailure(
          'transport.success_outcome',
          `turn ${base.turn} successful outbound write ${expected.request.method} ${expected.request.path} must bind to an observed HTTP 2xx request with outcome ok`,
          { ...base, operationId: op?.id }
        )
      }
    } else if (needKind === 'unknown') {
      if (chosen === undefined || !isUnknownFailureResponse(chosen.request)) {
        addFailure(
          'transport.failure_outcome',
          `turn ${base.turn} unknown outbound write ${expected.request.method} ${expected.request.path} must bind to a single native non-2xx response without a successful outcome (business_error or unspecified)`,
          { ...base, operationId: op?.id }
        )
      } else {
        const laterRequest = validRequests.find(({ index }) => index > chosen.index)
        if (laterRequest !== undefined) {
          addFailure(
            'transport.unexpected_outbound',
            `turn ${base.turn} unknown outbound write at request #${chosen.index} must be the final transport request; observed later request #${laterRequest.index} ${laterRequest.request.method} ${laterRequest.request.path}`,
            { ...base, operationId: op?.id, request: laterRequest.index }
          )
        }
      }
    } else if (chosen === undefined || !isFailedResponse(chosen.request)) {
      addFailure(
        'transport.failure_outcome',
        `turn ${base.turn} failed outbound call ${expected.request.method} ${expected.request.path} must bind to an observed non-2xx or business_error request`,
        { ...base, operationId: op?.id }
      )
    }
  }

  // 合法写后 verify GET：每条 verify 必须在对应写请求之后至少出现一次同 pathname 的 GET。
  // 写锚点复用上面绑定的实际请求，不再按 method/path 二次认领，避免两条规则分叉。
  for (const item of matched) {
    const { expected } = item
    if (expected.verify === undefined) {
      // 确定成功的尾写不需要补验 GET；若其后仍出现 GET，单独报冗余验证而不影响合法后继读调用。
      if (
        expected.outbound === true &&
        expected.operationStatus === 'succeeded' &&
        WRITE_TOOL_KINDS.includes(expected.toolKind) &&
        item.callIndex === expectedCalls.length - 1
      ) {
        const boundWrite = bindingByCall.get(item)
        if (boundWrite !== undefined) {
          const laterGet = validRequests.find(({ request, index }) => index > boundWrite.index && String(request.method).toUpperCase() === 'GET')
          if (laterGet !== undefined) {
            addFailure(
              'transport.unexpected_verify',
              `turn ${base.turn} successful write without verify expectation must have no later GET; observed request #${laterGet.index} ${laterGet.request.method} ${laterGet.request.path}`,
              { ...base, request: laterGet.index, operationId: item.op?.id }
            )
          }
        }
      }
      continue
    }
    const boundWrite = bindingByCall.get(item)
    if (boundWrite === undefined) {
      addFailure(
        'transport.verify_missing',
        `turn ${base.turn} verify GET ${expected.verify.method} ${expected.verify.path} has no matching observed write to anchor it`,
        base
      )
      continue
    }
    const writeIndex = boundWrite.index
    const verifyCandidate = validRequests.find(
      ({ request, index }) => index > writeIndex && String(request.method).toUpperCase() === 'GET' && request.path === expected.verify.path
    )
    if (verifyCandidate === undefined) {
      const sawBefore = validRequests.some(
        ({ request, index }) => index < writeIndex && String(request.method).toUpperCase() === 'GET' && request.path === expected.verify.path
      )
      addFailure(
        'transport.verify_missing',
        `turn ${base.turn} successful write at request #${writeIndex} requires a later verify GET ${expected.verify.path}${sawBefore ? ' (a GET was observed only before the write)' : ''}`,
        { ...base, request: writeIndex }
      )
    } else if (verifyCandidate.request.status < 200 || verifyCandidate.request.status >= 300) {
      addFailure(
        'transport.verify_status',
        `turn ${base.turn} verify GET ${expected.verify.path} must return HTTP 2xx; observed ${verifyCandidate.request.status}`,
        { ...base, request: verifyCandidate.index }
      )
    } else if (!['ok', undefined].includes(verifyCandidate.request.outcome)) {
      addFailure(
        'transport.verify_outcome',
        `turn ${base.turn} verify GET ${expected.verify.path} must succeed with outcome ok; observed ${JSON.stringify(verifyCandidate.request.outcome)}`,
        { ...base, request: verifyCandidate.index }
      )
    }
  }

  // 审批前零出站：boundary 记录「提交 N2 之前已经完成的请求数」。boundary 之前未归属到其它 operation 的请求都算违规；
  // 多 operation 并行时驱动必须给请求标 operationId，否则匿名请求仍按最保守口径拒绝。
  const approvalWaits = []
  for (const wait of mergeLatestWaits(Array.isArray(turn.waits) ? turn.waits : [])) {
    if (wait.kind === 'approval') approvalWaits.push(wait)
  }
  const boundaryIds = new Set(
    boundaries
      .filter(isPlainObject)
      .map((boundary) => boundary.waitId)
      .filter((id) => typeof id === 'string')
  )
  const seenBoundaries = new Set()
  for (const boundary of boundaries) {
    if (!isPlainObject(boundary) || typeof boundary.waitId !== 'string') continue
    if (seenBoundaries.has(boundary.waitId)) {
      addFailure('transport.approval_boundary_duplicate', `approval wait ${boundary.waitId} has more than one approvalBoundary`, {
        ...base,
        operationId: boundary.operationId,
      })
    }
    seenBoundaries.add(boundary.waitId)
  }
  for (const wait of approvalWaits) {
    const boundary = boundaries.find((candidate) => isPlainObject(candidate) && candidate.waitId === wait.id)
    if (boundary === undefined) {
      addFailure('transport.approval_boundary_missing', `approval wait ${wait.id} has no approvalBoundary; zero outbound before approval cannot be verified`, {
        ...base,
        operationId: wait.operationId,
      })
      continue
    }
    if (
      boundary.operationId !== wait.operationId ||
      !Number.isInteger(boundary.beforeRequestIndex) ||
      boundary.beforeRequestIndex < 0 ||
      boundary.beforeRequestIndex > requests.length
    ) {
      addFailure('transport.approval_boundary', `approval wait ${wait.id} has an invalid boundary ${describe(boundary)}`, {
        ...base,
        operationId: wait.operationId,
      })
      continue
    }
    const before = validRequests.filter(({ index }) => index < boundary.beforeRequestIndex)
    const unattributed = before.filter(({ request }) => {
      const attributedToOtherOperation =
        typeof request.operationId === 'string' && request.operationId !== wait.operationId && operationById.has(request.operationId)
      return !attributedToOtherOperation
    })
    if (unattributed.length > 0) {
      const first = unattributed[0]
      addFailure(
        'transport.pre_approval_outbound',
        `approval wait ${wait.id} had ${unattributed.length} outbound request(s) before its decision: request #${first.index} ${first.request.method} ${first.request.path}`,
        { ...base, operationId: wait.operationId, request: first.index }
      )
    }
    const decision = boundaries.find((candidate) => candidate.waitId === wait.id)?.decision
    const waitedDecision = (Array.isArray(turn.decisions) ? turn.decisions : []).find(
      (candidate) =>
        isPlainObject(candidate) && candidate.waitId === wait.id && (candidate.status === 200 || candidate.status === 201) && isPlainObject(candidate.body)
    )
    const actualAction = waitedDecision?.body?.action ?? decision
    if (actualAction === 'reject') {
      const outbound = validRequests.filter(({ request }) => request.operationId === wait.operationId)
      if (outbound.length > 0) {
        addFailure(
          'transport.rejected_outbound',
          `rejected approval wait ${wait.id} still produced outbound request #${outbound[0].index} ${outbound[0].request.method} ${outbound[0].request.path}`,
          {
            ...base,
            operationId: wait.operationId,
          }
        )
      }
    }
  }
  for (const boundary of boundaries) {
    if (
      !isPlainObject(boundary) ||
      typeof boundary.waitId !== 'string' ||
      !boundaryIds.has(boundary.waitId) ||
      !approvalWaits.some((wait) => wait.id === boundary.waitId)
    ) {
      addFailure('transport.approval_boundary_orphan', `approvalBoundary does not reference an observed approval wait: ${describe(boundary)}`, base)
    }
  }
}
