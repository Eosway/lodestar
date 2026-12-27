import type { SchemaSet } from '@eosway/lodestar-capset'

/** 三份 schema 的纯内存快照：unit 装载期校验只读此对象，禁止在此引入 fs/外部读盘；漂移由 contract/schema-snapshot-parity.test.ts 拦截。 */
export const schemas: SchemaSet = {
  capset: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://eosway.dev/lodestar/schemas/capset.schema.json',
    title: 'Lodestar Capset Manifest',
    description: '资产清单定义单个域的能力；装配清单只列成员，两者互斥。',
    oneOf: [
      {
        $ref: '#/$defs/assetManifest',
      },
      {
        $ref: '#/$defs/indexManifest',
      },
    ],
    $defs: {
      assetManifest: {
        title: '资产清单',
        type: 'object',
        additionalProperties: false,
        required: ['name', 'version', 'requiresKernel', 'capabilities'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          name: {
            type: 'string',
            pattern: '^[a-z][a-z0-9-]*$',
          },
          version: {
            type: 'string',
            pattern: '^\\d+\\.\\d+\\.\\d+$',
          },
          instance: {
            type: 'string',
          },
          requiresKernel: {
            type: 'string',
          },
          description: {
            type: 'string',
            maxLength: 200,
          },
          sources: {
            type: 'object',
            additionalProperties: {
              $ref: '#/$defs/source',
            },
          },
          capabilities: {
            $ref: '#/$defs/capabilities',
          },
        },
      },
      indexManifest: {
        title: '装配清单',
        type: 'object',
        additionalProperties: false,
        required: ['name', 'version', 'requiresKernel', 'members'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          name: {
            type: 'string',
            pattern: '^[a-z][a-z0-9-]*$',
          },
          version: {
            type: 'string',
            pattern: '^\\d+\\.\\d+\\.\\d+$',
          },
          instance: {
            type: 'string',
          },
          requiresKernel: {
            type: 'string',
          },
          description: {
            type: 'string',
            maxLength: 200,
          },
          members: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: {
              $ref: '#/$defs/member',
            },
          },
        },
      },
      member: {
        type: 'object',
        additionalProperties: false,
        required: ['dir'],
        properties: {
          dir: {
            type: 'string',
            pattern: '^[a-z][a-z0-9-]*$',
            description: '成员目录名，只允许小写字母、数字与连字符',
          },
          version: {
            type: 'string',
            description: '预留的版本声明，当前只记录不校验',
          },
          optional: {
            type: 'boolean',
          },
        },
      },
      capabilities: {
        type: 'object',
        additionalProperties: false,
        required: ['supported'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          supported: {
            type: 'array',
            items: {
              type: 'string',
            },
            uniqueItems: true,
          },
          degraded: {
            type: 'array',
            items: {
              $ref: '#/$defs/degraded',
            },
          },
          missing: {
            type: 'array',
            items: {
              $ref: '#/$defs/missing',
            },
          },
        },
      },
      source: {
        type: 'object',
        additionalProperties: false,
        required: ['method', 'path'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          method: {
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          },
          path: {
            type: 'string',
            pattern: '^/',
            description: '端点路径。可含 `{name}` 占位；占位的值由 binding 的 `pathParams` 提供，source 与 binding 必须声明同一个模板串。',
          },
          dataScope: {
            enum: ['actor', 'global'],
            description:
              '端点响应的收窄由谁决定：actor=按调用者收窄，不同账号看到不同数据；global=与调用者无关，所有人相同（字典、枚举、单位换算）。装载期声明，运行期不比对。',
          },
        },
      },
      degraded: {
        type: 'object',
        additionalProperties: false,
        required: ['tool', 'reason'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          tool: {
            type: 'string',
          },
          reason: {
            type: 'string',
          },
          limit: {
            type: 'string',
          },
        },
      },
      missing: {
        type: 'object',
        additionalProperties: false,
        required: ['tool', 'reason', 'resolution'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          tool: {
            type: 'string',
          },
          reason: {
            type: 'string',
          },
          resolution: {
            enum: ['not_exposed', 'degraded', 'planned'],
          },
          blocker: {
            enum: ['backend', 'gateway', 'frontend', 'none'],
          },
        },
      },
    },
  },
  tool: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://eosway.dev/lodestar/schemas/tool.schema.json',
    title: 'Lodestar Tool Contract',
    description: '工具语义契约。不得包含接口地址与客户字段名。',
    type: 'object',
    additionalProperties: false,
    required: [
      'name',
      'version',
      'title',
      'description',
      'kind',
      'granularity',
      'domain',
      'riskLevel',
      'executionPlane',
      'reversibility',
      'permissions',
      'inputSchema',
      'outputSchema',
      'timeoutMs',
      'retry',
      'audit',
    ],
    properties: {
      $schema: {
        type: 'string',
        description: '编辑器校验用，运行期忽略',
      },
      name: {
        type: 'string',
        pattern: '^[a-z][a-zA-Z0-9]*\\.[a-z][a-zA-Z0-9]*$',
        description: 'domain.verb，全局唯一',
      },
      version: {
        type: 'string',
        pattern: '^\\d+\\.\\d+\\.\\d+$',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 40,
      },
      description: {
        type: 'string',
        minLength: 1,
        maxLength: 400,
      },
      kind: {
        enum: ['business.query', 'business.command', 'device.command', 'knowledge.retrieve', 'ui.location', 'ui.target', 'ui.notice', 'external.notify'],
      },
      granularity: {
        enum: ['C1', 'C2', 'C3'],
      },
      domain: {
        type: 'string',
        pattern: '^[a-z][a-zA-Z0-9]*$',
      },
      riskLevel: {
        enum: ['R0', 'R1', 'R2', 'R3', 'R4'],
      },
      executionPlane: {
        enum: ['backend', 'device_gateway', 'frontend'],
      },
      reversibility: {
        enum: ['reversible', 'compensatable', 'irreversible'],
      },
      permissions: {
        type: 'array',
        items: {
          type: 'string',
          minLength: 1,
        },
        minItems: 1,
        uniqueItems: true,
      },
      inputSchema: {
        type: 'object',
      },
      outputSchema: {
        type: 'object',
      },
      semantics: {
        $ref: '#/$defs/semantics',
      },
      confirmation: {
        $ref: '#/$defs/confirmation',
      },
      idempotency: {
        $ref: '#/$defs/idempotency',
      },
      compensation: {
        $ref: '#/$defs/compensation',
      },
      evidencePolicy: {
        $ref: '#/$defs/evidencePolicy',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1000,
        maximum: 600000,
      },
      retry: {
        $ref: '#/$defs/retry',
      },
      audit: {
        $ref: '#/$defs/audit',
      },
      ui: {
        $ref: '#/$defs/ui',
      },
    },
    allOf: [
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              enum: ['business.command', 'device.command', 'external.notify'],
            },
          },
        },
        then: {
          required: ['idempotency', 'audit'],
          properties: {
            $schema: {
              type: 'string',
              description: '编辑器校验用，运行期忽略',
            },
            idempotency: {
              required: ['required'],
              properties: {
                required: {
                  const: true,
                },
              },
            },
            audit: {
              required: ['logInput', 'logOutput'],
              properties: {
                logInput: {
                  const: true,
                },
                logOutput: {
                  const: true,
                },
              },
            },
          },
        },
      },
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              enum: ['business.command', 'device.command', 'external.notify'],
            },
          },
        },
        then: {
          properties: {
            granularity: {
              not: {
                const: 'C1',
              },
            },
          },
        },
      },
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              enum: ['business.command', 'device.command', 'external.notify'],
            },
          },
        },
        else: {
          required: ['audit'],
          properties: {
            $schema: {
              type: 'string',
              description: '编辑器校验用，运行期忽略',
            },
            audit: {
              required: ['logInput'],
              description:
                '读类也必须显式表态：logInput 必须出现（false 合法），缺字段即装载失败。默认值是「不记」，而「不记」必须是有人选的，不是没人管的结果。',
            },
          },
        },
      },
      {
        if: {
          required: ['riskLevel'],
          properties: {
            riskLevel: {
              enum: ['R2', 'R3', 'R4'],
            },
          },
        },
        then: {
          required: ['confirmation'],
          properties: {
            confirmation: {
              required: ['required'],
              properties: {
                required: {
                  const: true,
                },
              },
            },
          },
        },
      },
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              const: 'knowledge.retrieve',
            },
          },
        },
        then: {
          required: ['evidencePolicy'],
        },
      },
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              enum: ['ui.location', 'ui.target', 'ui.notice'],
            },
          },
        },
        then: {
          properties: {
            $schema: {
              type: 'string',
              description: '编辑器校验用，运行期忽略',
            },
            executionPlane: {
              const: 'frontend',
            },
            riskLevel: {
              const: 'R0',
            },
          },
        },
      },
      {
        if: {
          required: ['kind'],
          properties: {
            kind: {
              const: 'device.command',
            },
          },
        },
        then: {
          properties: {
            $schema: {
              type: 'string',
              description: '编辑器校验用，运行期忽略',
            },
            executionPlane: {
              const: 'device_gateway',
            },
            reversibility: {
              const: 'irreversible',
            },
          },
        },
      },
      {
        description: '单向蕴含：删除型卡必须是不可逆操作。反向不成立——不可逆不代表删除，device.command 自己就强制不可逆。',
        if: {
          required: ['confirmation'],
          properties: {
            confirmation: {
              required: ['card'],
              properties: {
                card: {
                  const: 'delete',
                },
              },
            },
          },
        },
        then: {
          properties: {
            reversibility: {
              const: 'irreversible',
            },
          },
        },
      },
    ],
    $defs: {
      semantics: {
        type: 'object',
        additionalProperties: false,
        required: ['effect'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          effect: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
          },
          requires: {
            type: 'array',
            items: {
              type: 'string',
            },
          },
          postcondition: {
            type: 'string',
            maxLength: 200,
          },
        },
      },
      confirmation: {
        type: 'object',
        additionalProperties: false,
        required: ['required'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          required: {
            type: 'boolean',
          },
          ttlSeconds: {
            type: 'integer',
            minimum: 30,
            maximum: 3600,
          },
          summaryTemplate: {
            type: 'string',
            maxLength: 200,
          },
          card: {
            description:
              '确认卡类别，只用于面板分级渲染，不参与流程分档；与 packages/lodestar-spec/src/confirmation.ts 的 CONFIRMATION_CARDS 同源；装载期防线在此，编译期防线在 TS 类型',
            enum: ['create', 'update', 'delete', 'transition', 'other'],
          },
        },
      },
      idempotency: {
        type: 'object',
        additionalProperties: false,
        required: ['required'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          required: {
            type: 'boolean',
          },
          ttlSeconds: {
            type: 'integer',
            minimum: 60,
            maximum: 604800,
          },
          keyFrom: {
            type: 'array',
            items: {
              type: 'string',
            },
          },
        },
      },
      compensation: {
        type: 'object',
        additionalProperties: false,
        required: ['tool'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          tool: {
            type: 'string',
          },
          availableForSeconds: {
            type: 'integer',
            minimum: 0,
          },
        },
      },
      evidencePolicy: {
        type: 'object',
        additionalProperties: false,
        required: ['required'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          required: {
            type: 'boolean',
          },
          includeVersion: {
            type: 'boolean',
          },
          includeEffectiveDate: {
            type: 'boolean',
          },
        },
      },
      retry: {
        type: 'object',
        additionalProperties: false,
        required: ['maxAttempts'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          maxAttempts: {
            type: 'integer',
            minimum: 0,
            maximum: 5,
          },
          retryableCodes: {
            type: 'array',
            description: "可重试的错误码（ErrorCode 子集）。声明即替换默认 ['RATE_LIMITED','UPSTREAM_UNAVAILABLE']，不是追加。",
            items: {
              enum: [
                'INVALID_ARGUMENT',
                'NOT_FOUND',
                'PERMISSION_DENIED',
                'UPSTREAM_UNAUTHORIZED',
                'CONFLICT',
                'PRECONDITION_FAILED',
                'RATE_LIMITED',
                'TIMEOUT',
                'UPSTREAM_UNAVAILABLE',
                'CONFIRMATION_REQUIRED',
                'CONFIRMATION_EXPIRED',
                'CONFIRMATION_INVALID',
                'IDEMPOTENCY_CONFLICT',
                'STREAM_GAP',
                'STEP_LIMIT',
                'OUTPUT_INVALID',
                'UPSTREAM_NOT_JSON',
                'INTERNAL',
                'ITEM_NOT_FOUND',
                'APPROVAL_NOT_FOUND',
                'APPROVAL_ALREADY_DECIDED',
                'CONTEXT_OVERFLOW',
                'RUN_CANCELLED',
                'USER_REJECTED',
              ],
            },
          },
        },
      },
      audit: {
        type: 'object',
        additionalProperties: false,
        description:
          '记录粒度必须表态：logInput 必须出现（false 表示刻意不记入参），写类另要求 logOutput 为 true。缺字段即装载失败——默认是「不记」，而「不记」得是有人选的。',
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          logInput: {
            type: 'boolean',
          },
          logOutput: {
            enum: [false, 'summary', true],
          },
        },
      },
      ui: {
        type: 'object',
        description:
          '前端渲染提示：只声明怎么画，不参与执行。渲染器由面板负责。只约束已知的 chart；未知的展示字段照旧允许——现有资产已经用了 card/title，收紧成一个封闭对象等于让它们的装载失败。',
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          chart: {
            $ref: '#/$defs/chart',
          },
        },
      },
      chart: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'x', 'series'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          kind: {
            enum: ['line', 'bar', 'pie', 'scatter'],
            description:
              'line/bar：x 是「第几个」（标签或时间），series 各画一条曲线；scatter：x 是「多少」（数值），一条曲线就是一组点，x 与各 y 逐点对应；pie：只有一个 series，x 是分类标签、y 是数值。两类横轴不能互换——标签轴画成数值轴会把等距刻度变成误导。',
          },
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 80,
          },
          x: {
            type: 'string',
            minLength: 1,
            description: '横轴取值路径，与 binding 的 extract 同一套语法（$.a.b 或 $.a[*].b）；语法由装载期校验，不在这里用正则复述一遍。',
          },
          series: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: {
              $ref: '#/$defs/chartSeries',
            },
          },
          xLabel: {
            type: 'string',
            maxLength: 40,
          },
          yLabel: {
            type: 'string',
            maxLength: 40,
          },
        },
      },
      chartSeries: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'y'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
          },
          y: {
            type: 'string',
            minLength: 1,
          },
        },
      },
    },
  },
  binding: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://eosway.dev/lodestar/schemas/binding.schema.json',
    title: 'Lodestar Tool Binding',
    description: '工具到接口的映射。只允许参数映射、成功判定与核验断言，不允许条件分支。',
    type: 'object',
    additionalProperties: false,
    required: ['tool', 'request'],
    properties: {
      $schema: {
        type: 'string',
        description: '编辑器校验用，运行期忽略',
      },
      tool: {
        type: 'string',
        pattern: '^[a-z][a-zA-Z0-9]*\\.[a-z][a-zA-Z0-9]*$',
      },
      request: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'method', 'path'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          type: {
            const: 'http',
          },
          method: {
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          },
          path: {
            type: 'string',
            pattern: '^/',
            description: '出站路径。可含 `{name}` 占位（如 `/api/device/{deviceId}`），占位必须由 `pathParams` 提供值；缺值即失败，不允许多拼出一段。',
          },
          pathParams: {
            type: 'object',
            additionalProperties: {
              type: 'string',
              pattern: '^(\\$\\..*|\\{\\{ctx\\.[a-zA-Z0-9_.]+\\}\\})$',
            },
            description: '路径占位的取值：键必须是 path 里出现的占位名，值是与 query/body 同一套表达式。',
          },
          headers: {
            type: 'object',
            additionalProperties: {
              type: 'string',
            },
          },
          query: {
            type: 'object',
          },
          queryDefaults: {
            type: 'object',
            additionalProperties: {
              type: ['string', 'number', 'boolean'],
            },
            minProperties: 1,
          },
          body: {
            type: 'object',
          },
          successWhen: {
            $ref: '#/$defs/assertion',
          },
          businessFailure: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            description:
              '明确确定性业务失败证据的声明。仅此两种成立才算：HTTP 状态命中 httpStatuses（400–499 且排除 401/403/408/429），或 2xx 合法 JSON 且 when 成立。缺省 = 没有声明证据，已出站写失败只能视为 unknown。',
            properties: {
              httpStatuses: {
                type: 'array',
                minItems: 1,
                uniqueItems: true,
                items: {
                  type: 'integer',
                  minimum: 400,
                  maximum: 499,
                  not: {
                    enum: [401, 403, 408, 429],
                  },
                },
              },
              when: {
                $ref: '#/$defs/assertion',
              },
            },
            anyOf: [
              {
                required: ['httpStatuses'],
              },
              {
                required: ['when'],
              },
            ],
          },
          extract: {
            type: 'object',
          },
        },
      },
      verify: {
        type: 'object',
        additionalProperties: false,
        required: ['tool', 'args', 'expect'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          tool: {
            type: 'string',
          },
          args: {
            type: 'object',
          },
          expect: {
            $ref: '#/$defs/assertion',
          },
        },
      },
    },
    $defs: {
      assertion: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          $schema: {
            type: 'string',
            description: '编辑器校验用，运行期忽略',
          },
          path: {
            type: 'string',
            pattern: '^\\$\\.',
          },
          equals: {},
          allEquals: {},
          in: {
            type: 'array',
          },
          notEmpty: {
            type: 'boolean',
          },
          empty: {
            type: 'boolean',
          },
          gte: {
            type: 'number',
          },
          lte: {
            type: 'number',
          },
        },
      },
    },
  },
}
