# 持久化型別目錄

這份檔是程式從型別圖產生的，不要手改。重新產生：`pnpm --filter @nexus/harness run gen-persistence-catalog`。機器讀的版本是 [型別圖](persistence-schema.json)，變更紀錄見 [persistence-changes](../persistence-changes/README.md)。

讀法：

- `name: 型別` 是必填欄位，`name?: 型別` 是選填欄位（可以不出現）。
- `A | B` 是聯集；`"x"`、`1`、`true` 是字面量；`T[]` 是陣列；`[A, B?, ...C[]]` 是 tuple。
- `[key: K]: V` 是索引簽名；`{}` 是沒有欄位的物件。
- `不透明<any>`、`不透明<unknown>`：這套檢查看不到裡面的結構，裡面的變更不會改摘要，審查時要另外看。
- `#3=` 標記一個遞迴型別，裡面的 `→#3` 指回它。

## 根

### SessionHeader

- 種類：header
- 摘要：`69710938bf00149faf5717f7cf6309aeaf908413aff61b6d8403bc43326f9bdc`

```text
{
  build?: {
    commit: null | string
    dirty: null | boolean
  }
  configHash?: string
  createdAt: number
  cwd?: string
  embedOrigin?: {
    embedder: string
    loginSessionSha256: string
  }
  eventsBeforeV58?: number
  id: string
  isSeeded?: true
  modelEntryId?: string
  origin?: "subagent"
  owner?: {
    userId: string
  }
  parentSession?: string
  plugins?: {
    disabled: boolean
    id?: string
    name: string
  }[]
  profile?: "embed"
  version: 58
  workspaceRoot?: string
}
```

### JsonlHeaderLine

- 種類：header
- 摘要：`245fb09662bbd42e0d7d263283638f26e4a663cdf28389a3e5d8837d6331f2c0`

```text
{
  build?: {
    commit: null | string
    dirty: null | boolean
  }
  configHash?: string
  createdAt: number
  cwd?: string
  embedOrigin?: {
    embedder: string
    loginSessionSha256: string
  }
  eventsBeforeV58?: number
  id: string
  isSeeded?: true
  migratedFrom?: {
    acceptedBytes: number
    bytes: number
    sha256: string
  }
  modelEntryId?: string
  origin?: "subagent"
  owner?: {
    userId: string
  }
  parentSession?: string
  plugins?: {
    disabled: boolean
    id?: string
    name: string
  }[]
  profile?: "embed"
  type: "session"
  version: 58
  workspaceRoot?: string
}
```

### SessionEventEnvelope

- 種類：事件封裝
- 摘要：`c9cd811f116e3899c6fa50df6f380210a497572501f1084e8090a16c40c71f75`

```text
{
  ignorable?: true
  seq: number
  time: number
  type: string
}
```

### event:approval/asked

- 種類：事件
- 摘要：`beab7f65c0aae46d18359377431c6e8c43df48b6174b7648e10fbece371f9b5b`

```text
{
  data: {
    callId?: string
    id: string
    reason?: string
    toolName: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "approval/asked"
}
```

### event:approval/decided

- 種類：事件
- 摘要：`575e4c1377d9b31802e69a38bb96248065397e05af6d0818a78c4758dd069835`

```text
{
  data: {
    id: string
    outcome: "allowed-once" | "cancelled" | "rejected" | "unavailable"
  }
  ignorable?: true
  seq: number
  time: number
  type: "approval/decided"
}
```

### event:approval/policy

- 種類：事件
- 摘要：`6d9822a08de29960dfba096b8244ae846c09c3d0e176bee753f901d2a34c512c`

```text
{
  data: {
    policy: "ask" | "never"
    source?: "delegation"
  }
  ignorable?: true
  seq: number
  time: number
  type: "approval/policy"
}
```

### event:assistant/attempt

- 種類：事件
- 摘要：`74585b8ee1364035461dc3731b81c779712f543d75d32786e79a708c72c6cc01`

```text
{
  data: {
    message: {
      data: {
        additional_kwargs?: {
          [key: string]: 不透明<any>
        }
        content:
          | string
          | {
            id?: string
            type: string
            [key: string]: 不透明<unknown>
          }[]
        id?: string
        name?: string
        response_metadata?: {
          [key: string]: 不透明<any>
        }
        role?: string
        tool_call_id?: string
      }
      type: string
    }
    modelCall?: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "assistant/attempt"
}
```

### event:assistant/message

- 種類：事件
- 摘要：`d5a5b88770bd6cc55aebacc5d9149ddab84fad10ad4c8efb6ea6196fabeeb310`

```text
{
  data: {
    interrupted?: true
    message: {
      data: {
        additional_kwargs?: {
          [key: string]: 不透明<any>
        }
        content:
          | string
          | {
            id?: string
            type: string
            [key: string]: 不透明<unknown>
          }[]
        id?: string
        name?: string
        response_metadata?: {
          [key: string]: 不透明<any>
        }
        role?: string
        tool_call_id?: string
      }
      type: string
    }
    modelCall?: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "assistant/message"
}
```

### event:command/done

- 種類：事件
- 摘要：`20d009a9d3d8202e68b7d006eb8e26000534b20c1bf375ddfe729b1e63dcec02`

```text
{
  data: {
    commandId: string
    kind: "error" | "success"
    text?: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "command/done"
}
```

### event:command/run

- 種類：事件
- 摘要：`3a1db36b8232545cf78fb5cc8b8f4df22a1a4d6e07206d80cb64da40d3a0c9ff`

```text
{
  data: {
    args?: string
    commandId: string
    name: string
    source: {
      kind: "user"
    }
  }
  ignorable?: true
  seq: number
  time: number
  type: "command/run"
}
```

### event:compaction/prune

- 種類：事件
- 摘要：`4658006180707225ea21a3764eb07cabcd388c36e533083d131c1877e10a71b6`

```text
{
  data: {
    results: {
      callId: string
      content:
        | string
        | {
          id?: string
          type: string
          [key: string]: 不透明<unknown>
        }[]
      originalChars: number
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "compaction/prune"
}
```

### event:compaction/summary

- 種類：事件
- 摘要：`d097ba5cc030e48c8c47ebeb3cdaab0ea0a65ae67aa3a4934b4662621860f7c4`

```text
{
  data: {
    beforeCall?: true
    cutoffIndex: number
    durationMs?: number
    filePath: null | string
    messagesBefore: number
    summary?: {
      data: {
        additional_kwargs?: {
          [key: string]: 不透明<any>
        }
        content:
          | string
          | {
            id?: string
            type: string
            [key: string]: 不透明<unknown>
          }[]
        id?: string
        name?: string
        response_metadata?: {
          [key: string]: 不透明<any>
        }
        role?: string
        tool_call_id?: string
      }
      type: string
    }
    usage?: {
      cacheReadTokens?: number
      cacheWriteTokens?: number
      inputTokens: number
      outputTokens: number
      totalTokens: number
    }
  }
  ignorable?: true
  seq: number
  time: number
  type: "compaction/summary"
}
```

### event:compaction/truncate-args

- 種類：事件
- 摘要：`26833d34e07d376c6a2bd21cbb1cd2671e63c076d6dec6bc9e78f192695d93d3`

```text
{
  data: {
    calls: {
      args: {
        [key: string]: {
          originalChars: number
          value: string
        }
      }
      callId: string
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "compaction/truncate-args"
}
```

### event:context/measure

- 種類：事件
- 摘要：`8d222261f5cf81586b6abc1a4a0e996f7c28b9e87fed017666352233619e9af6`

```text
{
  data: {
    approxTokens: number
    breakdown?: {
      messageParts?: {
        conversationTokens: number
        injectedTokens: number
        summaryIndexTokens?: number
        summaryTokens: number
        toolResultTokens: number
      }
      messageTokens: number
      systemTokens: number
      toolsTokens: number
    }
    messageCount: number
    messagesCompactable?: boolean
    modelCall?: number
    sources?: {
      bytes: number
      deferredBytes?: number
      id: string
      limit?: number
    }[]
    thresholds: {
      type: "messages" | "tokens"
      value: number
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "context/measure"
}
```

### event:deliverables/presented

- 種類：事件
- 摘要：`a4ba17585678f177ebd69d71a59c326727360e6fc8da578cf504f561f0c1fda6`

```text
{
  data: {
    callId: string
    files: {
      description?: string
      path: string
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "deliverables/presented"
}
```

### event:feedback/message-delete

- 種類：事件
- 摘要：`6eea28afdf064f0382681d2b3f7ff22e177e598ad4461627466194427836475e`

```text
{
  data:
    | {
      messageId: string
    }
    | {
      turn: number
    }
  ignorable?: true
  seq: number
  time: number
  type: "feedback/message-delete"
}
```

### event:feedback/message-put

- 種類：事件
- 摘要：`d9d7f36f5837957be407f076b986a13e957723d3e3ee1fa61a90262c4fedd9f9`

```text
{
  data: {
    item:
      | {
        category?: "instruction-following" | "other" | "product-interaction" | "resource-cost" | "security-privacy-permission" | "service-stability" | "task-result"
        createdAt: number
        messageId: string
        note?: string
        rating: "negative" | "positive"
        updatedAt: number
        version: string
      }
      | {
        category?: "instruction-following" | "other" | "product-interaction" | "resource-cost" | "security-privacy-permission" | "service-stability" | "task-result"
        createdAt: number
        note?: string
        rating: "negative" | "positive"
        turn: number
        updatedAt: number
        version: string
      }
  }
  ignorable?: true
  seq: number
  time: number
  type: "feedback/message-put"
}
```

### event:feedback/record

- 種類：事件
- 摘要：`9208c016a6f294e1b938cdda50232c7a72c220f668aa23ba0c8743e69159f279`

```text
{
  data: {
    category?: "instruction-following" | "other" | "product-interaction" | "resource-cost" | "security-privacy-permission" | "service-stability" | "task-result"
    text?: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "feedback/record"
}
```

### event:goal/change

- 種類：事件
- 摘要：`78d8c22a038fd8714e31156fb5eae3b1b4c129484edbd6d211b33e70da79c193`

```text
{
  data:
    | {
      cleared: {
        id: string
        revision: number
      }
      clearedAt: number
      kind: "goal/change"
      operation: "clear"
      version: 1
    }
    | {
      createdAt: number
      goal: {
        blockedReason?: {
          code: string
          message: string
        }
        id: string
        maxGoalRounds: number
        objective: string
        phase: "active" | "blocked" | "complete" | "paused"
        revision: number
      }
      kind: "goal/change"
      operation: "complete" | "block" | "create" | "resume" | "edit" | "pause"
      roundsStarted: number
      updatedAt: number
      version: 1
    }
  ignorable?: true
  seq: number
  time: number
  type: "goal/change"
}
```

### event:host-tools/declared

- 種類：事件
- 摘要：`5b44009b73d65cc51f868a8e0875a7d9a6a0c6c9c261e67830e84a08313c4644`

```text
{
  data: {
    tools: {
      description: string
      name: string
      parameters: {
        [key: string]: 不透明<unknown>
      }
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "host-tools/declared"
}
```

### event:image/offload

- 種類：事件
- 摘要：`9b6b08a57be7ca6b0162cc154f6c802aa6ed8e22a3acae211514cdab04a54e9b`

```text
{
  data: {
    targets: {
      imageIndexes: number[]
      seq: number
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "image/offload"
}
```

### event:inbox/spliced

- 種類：事件
- 摘要：`54701af63be8855e21f69b7b3ada2940c6d4419b0e510bcc4f6f2cf1a90f4a9e`

```text
{
  data: {
    inserted: {
      attachments?: (
        | {
          attachmentId: string
          bytes: number
          height: number
          mediaType: "image/gif" | "image/jpeg" | "image/png" | "image/webp"
          name?: string
          originalDimensions?: {
            height: number
            width: number
          }
          type: "image"
          width: number
        }
        | {
          attachmentId: string
          bytes: number
          name: string
          type: "file"
        })[]
      context?: {
        label: string
      }
      id: string
      mention?: {
        kind: "subagent"
        name: string
        tool?: "subagent" | "task"
      }
      source:
        | {
          cause?:
            | {
              kind: "hook"
              reason: string
            }
            | {
              kind: "parent"
            }
            | {
              kind: "user"
            }
          kind: "subagent-settled"
          reason?: "refusal" | "aborted" | "completed" | "error" | "max-tokens"
          senderSessionId: string
          summary: string
        }
        | {
          clientTimeZone?: string
          kind: "user"
          requestId?: string
        }
        | {
          goalId: string
          kind: "goal"
          revision: number
          round: number
        }
        | {
          kind: "agent-message"
          senderSessionId: string
        }
      text: string
    }[]
    outcome?: "canceled"
    removedCount?: number
    start: number
    target: "next-turn" | "next-step"
  }
  ignorable?: true
  seq: number
  time: number
  type: "inbox/spliced"
}
```

### event:interrupt/raised

- 種類：事件
- 摘要：`b7bac3fd861e8d16568b15a14660d69c78466447df7192e908dc1c98ac68532d`

```text
{
  data: {
    interruptId: string
    outcome?: {
      current: {
        callId: string
        child?: string
        seq: number
        toolName: string
      }
      question: string
    }
  }
  ignorable?: true
  seq: number
  time: number
  type: "interrupt/raised"
}
```

### event:interrupt/system-answered

- 種類：事件
- 摘要：`2d78ab9620754902e3d5458f776293138edc3cb69d091365f5b0e5609668ecae`

```text
{
  data: {
    interruptId: string
    keys: string[]
    reason: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "interrupt/system-answered"
}
```

### event:llm/retry

- 種類：事件
- 摘要：`66d9aeeb2176131221e636ac440e02b78c3cf171a2949e189754a93bc0cb207e`

```text
{
  data: {
    delayMs?: number
    failure: {
      code: string
      message: string
      requestId?: string
      status?: number
    }
    maxRetries: number
    modelCall?: number
    retry: number
    retryId: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "llm/retry"
}
```

### event:llm/retry-started

- 種類：事件
- 摘要：`f78589344bbb8d05af36277f97ba311931933e90786aadc7f747ea01c6f4cfd9`

```text
{
  data: {
    modelCall?: number
    retry: number
    retryId: string
    waitedMs: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "llm/retry-started"
}
```

### event:model/end

- 種類：事件
- 摘要：`59c29e2a970325ea7b9fdf41f4c329f6e9f186957d1f12c4e82690cf45f0fd8a`

```text
{
  data: {
    modelCall?: number
    outcome?: "aborted" | "error"
  }
  ignorable?: true
  seq: number
  time: number
  type: "model/end"
}
```

### event:model/first-token

- 種類：事件
- 摘要：`5fb5500235067a89aa14b394e4c08c8894b839a7e8e359c964edbf9ef920185e`

```text
{
  data: {
    modelCall: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "model/first-token"
}
```

### event:model/selection

- 種類：事件
- 摘要：`c2629cef9d55faec17007cbfa334e4956ce5f5a59a184e7b48f816d9ce41dbf2`

```text
{
  data: {
    modelId: string
    reasoningEffort?: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "model/selection"
}
```

### event:model/start

- 種類：事件
- 摘要：`67a5d3e4f7ef1db7980ddbe236264bb094e34ba15e235098da5981f0e6043908`

```text
{
  data: {
    route?: {
      effort?: string
      model: string
    }
  }
  ignorable?: true
  seq: number
  time: number
  type: "model/start"
}
```

### event:model/usage

- 種類：事件
- 摘要：`477291c0f5e37c0b04a2da90de6ddecc62b069f58c994de6933cc6fda672fdb4`

```text
{
  data: {
    cacheReadTokens?: number
    cacheWriteTokens?: number
    inputTokens: number
    modelCall?: number
    outcome?: "aborted" | "error"
    outputTokens: number
    totalTokens: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "model/usage"
}
```

### event:permission/preset

- 種類：事件
- 摘要：`103dc14ad4179a892386a0b3a7e4ee80672501b55d4cd8482d726f5739ea2518`

```text
{
  data: {
    preset: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "permission/preset"
}
```

### event:plan/mode

- 種類：事件
- 摘要：`b9236851030931931f5684abb4ad03cb4b7164049ef05192601dc1a6772f1b15`

```text
{
  data: {
    active: boolean
  }
  ignorable?: true
  seq: number
  time: number
  type: "plan/mode"
}
```

### event:request/header

- 種類：事件
- 摘要：`363fbac0050a27f87a2aa81e5b73ad8889ec3dee969fc89b589444bc0bdd10c0`

```text
{
  data: {
    header: {
      config: {
        extra?: {
          [key: string]: 不透明<unknown>
        }
        maxTokens?: number
        model?: string
        reasoningEffort?: string
        stop?: string[]
        temperature?: number
        topP?: number
      }
      tools?: {
        description?: string
        name: string
        parameters?: 不透明<unknown>
      }[]
    }
    modelCall?: number
    reason: "change" | "initial"
  }
  ignorable?: true
  seq: number
  time: number
  type: "request/header"
}
```

### event:request/system

- 種類：事件
- 摘要：`d45ef53414a2399b712c1dfb656e90d509709ba4cb0761cb13c2b868a5816a4e`

```text
{
  data: {
    modelCall?: number
    reason: "change" | "initial"
    system: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "request/system"
}
```

### event:sandbox/mode

- 種類：事件
- 摘要：`dbd94ed5e91b70e2f24a7834cbb6d4f80f2364f2482dc5996c7b5ab518eaafd0`

```text
{
  data: {
    mode: "danger-full-access" | "read-only" | "workspace-write"
    source?: "delegation"
  }
  ignorable?: true
  seq: number
  time: number
  type: "sandbox/mode"
}
```

### event:session/end-seed

- 種類：事件
- 摘要：`e436ba3b86f7031927b102f4f361626674b71ed304910e4e8269c03e88530d25`

```text
{
  data: {
    inherited?: true
  }
  ignorable?: true
  seq: number
  time: number
  type: "session/end-seed"
}
```

### event:session/resumed

- 種類：事件
- 摘要：`46c2b6c4d5dbc4271ebe4ef5ec5209ddfc5b267bbe354fc87ce9c5bb3bc70e16`

```text
{
  data: {
    build: {
      commit: null | string
      dirty: null | boolean
    }
    configHash?: string
    plugins: {
      disabled: boolean
      id?: string
      name: string
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "session/resumed"
}
```

### event:session/title

- 種類：事件
- 摘要：`dda12a5bc2750ba4b3f508a1e46adb244f727738355e589e0047292072ba720a`

```text
{
  data: {
    messageSeqs: number[]
    source:
      | {
        kind: "provider"
        model?: {
          model: string
          provider: string
        }
        provider: string
      }
      | {
        kind: "fallback"
      }
      | {
        kind: "user"
      }
    title: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "session/title"
}
```

### event:session/title-llm-request

- 種類：事件
- 摘要：`0d2720e89f07b8c0aff1363e57c66b15356dcf70ab3561bea82bbf2054112cee`

```text
{
  data: {
    maxTokens: number
    messageSeqs: number[]
    messages: {
      content: string
      role: "user"
    }[]
    reasoningEffort?: string
    route: {
      model: string
      provider: string
    }
    system: string
    titleProvider: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "session/title-llm-request"
}
```

### event:session/title-llm-response

- 種類：事件
- 摘要：`23b8ca969bc70e8e1a954e950bc4c5e7acd9e463214e08832101dfc3c55754b7`

```text
{
  data: {
    finishReason?: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "session/title-llm-response"
}
```

### event:subagent/catalog

- 種類：事件
- 摘要：`cf252cf0e7bdb286501224f79867a13b16b6b4b6c79da218e23b3d7dc41a3e85`

```text
{
  data: {
    callId: string
    childId: string
    mode: "continuable" | "one-shot"
  }
  ignorable?: true
  seq: number
  time: number
  type: "subagent/catalog"
}
```

### event:subagent/descriptor

- 種類：事件
- 摘要：`244dbff07648bba800ef7d9c6f819b54fe0f0752a0583b911eee168ea2c8fa0d`

```text
{
  data: {
    effort?: string
    mode: "continuable"
    model?: string
    subagent: string
    version: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "subagent/descriptor"
}
```

### event:subagent/model-selection-policy

- 種類：事件
- 摘要：`1e1c35d03c129bbdb663cd411431185d2670e4377096c4fd3adcaae4c03925b8`

```text
{
  data: {
    allowedModels: string[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "subagent/model-selection-policy"
}
```

### event:todo/write

- 種類：事件
- 摘要：`b3aab765b83af1d938f60de6c5e378a70b8b9bc4ee1aa7a469deb23ef60ec87d`

```text
{
  data: {
    todos: {
      content: string
      status: "completed" | "in_progress" | "pending"
    }[]
  }
  ignorable?: true
  seq: number
  time: number
  type: "todo/write"
}
```

### event:tool/call

- 種類：事件
- 摘要：`2d3dabed3152115b860f980810068d8baa1978b3cd88ec7dfcba03051e999d41`

```text
{
  data: {
    arguments: string
    callId: string
    name: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "tool/call"
}
```

### event:tool/outcome-choice

- 種類：事件
- 摘要：`0d55504c174cd3bbdf32792501a75ade03b80c2ad9310bfd3eac919b6d52fa28`

```text
{
  data: {
    choice: "done" | "redo" | "stop"
    current: {
      callId: string
      child?: string
      seq: number
      toolName: string
    }
    interruptId: string
    question: string
    unknown:
      | {
        callId: string
        child?: string
        seq: number
        toolName: string
      }
      | {
        child: string
        unreadable: true
      }
  }
  ignorable?: true
  seq: number
  time: number
  type: "tool/outcome-choice"
}
```

### event:tool/result

- 種類：事件
- 摘要：`56af1dd63d02bb41d1b26d5735fe079c5e36e119da2d33c602d86fc8813047a9`

```text
{
  data: {
    callId: string
    error?: {
      code: string
      name: string
    }
    isError: boolean
    message?: {
      data: {
        additional_kwargs?: {
          [key: string]: 不透明<any>
        }
        content:
          | string
          | {
            id?: string
            type: string
            [key: string]: 不透明<unknown>
          }[]
        id?: string
        name?: string
        response_metadata?: {
          [key: string]: 不透明<any>
        }
        role?: string
        tool_call_id?: string
      }
      type: string
    }
    meta?: 不透明<unknown>
  }
  ignorable?: true
  seq: number
  time: number
  type: "tool/result"
}
```

### event:turn/end

- 種類：事件
- 摘要：`faedc6dc8eb7cbf70b93fddef8c04f743f68877a0a3e4b0778ac6d12e6c20428`

```text
{
  data: {
    reason?:
      | {
        cause:
          | {
            kind: "user"
          }
          | {
            kind: "hook"
            reason: string
          }
          | {
            kind: "parent"
          }
        kind: "aborted"
      }
      | {
        kind: "blocked"
      }
      | {
        kind: "interrupted"
      }
      | {
        kind: "max-tokens"
      }
      | {
        kind: "max-turns"
      }
  }
  ignorable?: true
  seq: number
  time: number
  type: "turn/end"
}
```

### event:turn/failed

- 種類：事件
- 摘要：`29a3062425c7534df445dd3edcf1aebb6a6761daaadc53fe6e440909d244cb76`

```text
{
  data: {
    error?: {
      code: string
      message: string
      requestId?: string
      status?: number
    }
    message: string
  }
  ignorable?: true
  seq: number
  time: number
  type: "turn/failed"
}
```

### event:turn/label

- 種類：事件
- 摘要：`d6f5964fdd9a27c91aa5ed179c10d6d85f6539b48f7de3a45440def0d9901d13`

```text
{
  data: {
    status: "answered" | "partial" | "unanswered"
    topic: string
    topics?: string[]
    topicsVersion: number
    turnSeq: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "turn/label"
}
```

### event:turn/label-correction

- 種類：事件
- 摘要：`c0b29162705a0619927c681e53d4ec4a29657ddd9fcebc29de1c0885a7c028f2`

```text
{
  data: {
    by: string
    status: "answered" | "partial" | "unanswered"
    topic: string
    topics?: string[]
    topicsVersion: number
    turnSeq: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "turn/label-correction"
}
```

### event:turn/label-request

- 種類：事件
- 摘要：`1d463285a2ffd2f435c90d7c4f98626a3331c02db0b9b9970e001f0bef42b1b6`

```text
{
  data: {
    answerTruncated?: true
    labeler: string
    maxTokens: number
    messages: {
      content: string
      role: "user"
    }[]
    questionTruncated?: true
    reasoningEffort?: string
    route: {
      model: string
      provider: string
    }
    system: string
    topicsVersion: number
    turnSeq: number
  }
  ignorable?: true
  seq: number
  time: number
  type: "turn/label-request"
}
```

### event:turn/start

- 種類：事件
- 摘要：`396e48cc21e51be749fd2f084515c5467ec7f6d8f24b143ea2a311316c5f99c7`

```text
{
  data:
    | {
      attachments?: (
        | {
          attachmentId: string
          bytes: number
          height: number
          mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif"
          name?: string
          originalDimensions?: {
            height: number
            width: number
          }
          type: "image"
          width: number
        }
        | {
          attachmentId: string
          bytes: number
          name: string
          type: "file"
        })[]
      clientTimeZone?: string
      context?: {
        label: string
      }
      kind: "message"
      mention?: {
        kind: "subagent"
        name: string
        tool?: "subagent" | "task"
      }
      requestId?: string
      runId?: string
      text: string
    }
    | {
      cause?:
        | {
          kind: "hook"
          reason: string
        }
        | {
          kind: "parent"
        }
        | {
          kind: "user"
        }
      kind: "subagent-settled"
      reason?: "aborted" | "completed" | "error" | "max-tokens" | "refusal"
      senderSessionId: string
      summary: string
      text: string
    }
    | {
      goalId: string
      kind: "goal"
      revision: number
      round: number
      text: string
    }
    | {
      kind: "agent-message"
      senderSessionId: string
      text: string
    }
    | {
      kind: "resume"
    }
  ignorable?: true
  seq: number
  time: number
  type: "turn/start"
}
```

### event:user/message

- 種類：事件
- 摘要：`8ce7d58ecb2675c0ad02d1513108e397327ef44bcf36655a3586c64266ba1527`

```text
{
  data: {
    message: {
      data: {
        additional_kwargs?: {
          [key: string]: 不透明<any>
        }
        content:
          | string
          | {
            id?: string
            type: string
            [key: string]: 不透明<unknown>
          }[]
        id?: string
        name?: string
        response_metadata?: {
          [key: string]: 不透明<any>
        }
        role?: string
        tool_call_id?: string
      }
      type: string
    }
    source:
      | {
        cause?:
          | {
            kind: "hook"
            reason: string
          }
          | {
            kind: "user"
          }
          | {
            kind: "parent"
          }
        form: "notice"
        kind: "subagent-settled"
        reason?: "aborted" | "completed" | "error" | "max-tokens" | "refusal"
        senderSessionId: string
        summary: string
      }
      | {
        clientTimeZone?: string
        kind: "user"
        requestId?: string
      }
      | {
        form: "instructions"
        kind: "skill-invocation"
        name: string
      }
      | {
        form: "recall"
        kind: "session-reference"
        references: {
          capturedFormatVersion: number
          capturedThroughSeq: number | null
          compacted: boolean
          inputIndex: number
          label: string
          omittedBytes: number
          omittedMessages: number
          originalMessages: number
          retainedMessages: number
          sessionId: string
          truncated: boolean
        }[]
        version: 1
      }
      | {
        form: "relay"
        kind: "agent-message"
        senderSessionId: string
      }
      | {
        form?: "instructions"
        kind: "plugin"
        plugin: string
      }
  }
  ignorable?: true
  seq: number
  time: number
  type: "user/message"
}
```

### event:workspace/changes

- 種類：事件
- 摘要：`e3397373141213208d1af021433328a7992bcb50f5899e0b27e7e0e66a721597`

```text
{
  data: {
    [key: string]: never
  }
  ignorable?: true
  seq: number
  time: number
  type: "workspace/changes"
}
```

## 具名型別

### `RequestConfig`

- 摘要：`1456b14221b7b11fda1ed6228e18180e0646291b8bd94b8a4a987ace483822b4`
- 宣告：`harness/packages/nexus-core/src/request-snapshot.ts`

### `NexusMessageData`

- 摘要：`17454f59df3c152370461e90e5bf45544acb079fda7c91126aef2a06fcb1ca69`
- 宣告：`harness/packages/nexus-core/src/nexus-message.ts`

### `TurnAbortCause`

- 摘要：`1eec7860d03ccfce98b4c825f355fa7cecaa212f1e5c66069c1cc2df7caa4520`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `SubagentCatalogMode`

- 摘要：`1ef2f61593bf04db632107b2400ab138984849664344a10357d80c328b4c7fd2`
- 宣告：`harness/packages/nexus-core/src/subagent-catalog.ts`

### `SubagentCatalogData`

- 摘要：`23b0d79b199ae8b1e4e8e80aa6076721baa809ed95201d916c18423d41c08a95`
- 宣告：`harness/packages/nexus-core/src/subagent-catalog.ts`

### `JsonlHeaderLine`

- 摘要：`245fb09662bbd42e0d7d263283638f26e4a663cdf28389a3e5d8837d6331f2c0`
- 宣告：`harness/apps/harness/src/jsonl-session-store.ts`

### `TurnLabelStatus`

- 摘要：`29f8a2d9e6fe1a826e5efbbf5f0716a70934bd3c05e701704e52f89259a531f8`
- 宣告：`harness/packages/nexus-wire/src/turn-labels.ts`

### `TodoStatus`

- 摘要：`2d1a75e9d07a6bf63dd9656afe57597b5a36b2654b1486218c21f9fad9d3e980`
- 宣告：`harness/packages/nexus-core/src/todo.ts`

### `GoalPhase`

- 摘要：`36937c16d374a34d23983b4351bb1c9fc7e78c7b18c77b140280d956b9cbf370`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `ToolErrorInfo`

- 摘要：`39c7ec8c764ec1cd9a83693ffcaec8751a097fe784d704ccd366732bc47ba9b6`
- 宣告：`harness/packages/nexus-core/src/tool-error-codes.ts`

### `MessageFeedbackPut`

- 摘要：`464d0866fd23d73f20a676c9938be4599e3d2cbb5371a73d82708e15bbabbef2`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `ApprovalPolicyValue`

- 摘要：`49a10d1bd59cfa3dee0365e1f0c57b9751d64a5e807cdacb4435f24ef47b7a0e`
- 宣告：`harness/packages/nexus-core/src/approval-policy.ts`

### `SubagentMentionRef`

- 摘要：`4ac69f1071474a441162cfd716c8052f0cc715bef9df40cd9559fe00cc97ca08`
- 宣告：`harness/packages/nexus-core/src/subagent-mention.ts`

### `QueuedInputSource`

- 摘要：`4ad2ab978c05fbab0a7ae4f03c9022f49b50f5601ed6581a53c76fad72876280`
- 宣告：`harness/packages/nexus-core/src/inbox.ts`

### `OutcomeChoice`

- 摘要：`544dea51a1ac1d77affa77ec520cae9cbddfb71aad0d99cb12bc62b5cf5c297a`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `StoredSessionBuild`

- 摘要：`54e90a3fdea3ccef42baf5689bf1cadcc137560f6f866c93fbe3bc625ad6a15d`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `LegacyTurnFeedbackItem`

- 摘要：`5b96869aa8bfb29f0aa8d3e06769d0246cdd0838642c73126383c4b16873ff84`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `MessageFeedbackDelete`

- 摘要：`5eab246aadb68786ec3843acb8bb15de918862aeaafa60a4b195bb42eecacc91`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `UnreadableLogRef`

- 摘要：`5fa53cfdfcc47b1573bab8cf7e4fe9ba43ed56a1de9ddee05b51b5b4f2a02a09`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `ImageMediaType`

- 摘要：`672e814e11e793da0e4d6678efa7f543f4e080d4d20378fe17840d260f328acd`
- 宣告：`harness/packages/nexus-core/src/attachment-ref.ts`

### `MessageFeedbackRating`

- 摘要：`68b4a4cc909b5fb1d13c3d9f65bcd68999c7b95f12d9cf6c5d2d23439017f030`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `StoredSessionHeader`

- 摘要：`69710938bf00149faf5717f7cf6309aeaf908413aff61b6d8403bc43326f9bdc`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `AttachmentRef`

- 摘要：`6a28417315534bd104a2cf6068cc4053c8d67c0786908f8f35176d5aa99e0fa0`
- 宣告：`harness/packages/nexus-core/src/attachment-ref.ts`

### `FeedbackRecord`

- 摘要：`6d30dd1d7db618cc1d764b341645d58f13056d370e2688ee5a4cc3884c059892`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `LoggedCallRef`

- 摘要：`6e41ecaa0d750b08e9d290aa7c01f277c837494e858c5d50152ec54e447a8252`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `GoalChangeMeta`

- 摘要：`6ed77328fd6cc0f04bf2a981bd5b8b49739ef1848565c3567bb934415195da2a`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `GoalSnapshotChangeMeta`

- 摘要：`79b0c9445d86560bec0f179c4f5704b453af73e028d5906056c3d13337aab06c`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `GoalClearChangeMeta`

- 摘要：`7ae42f5f1d4204fc2069c0ced846bd4479374aff907087a79322a67b5cb108a1`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `PresentedFile`

- 摘要：`7d0f09d3973b3df510e1f28617925f0544b8fc442e6c81091b52622bad9b714b`
- 宣告：`harness/packages/nexus-core/src/deliverables.ts`

### `TurnLabelValue`

- 摘要：`7dfaefde1387e77da953e4634c5bb5bf8bbf0e3b967afcbbdccdd848ffe876c2`
- 宣告：`harness/apps/harness/src/turn-labels/turn-label-events.ts`

### `TodoItem`

- 摘要：`818a00d539f6cdca0a688bb1891775f7574b76928cbcbbbe20bb06819de3f91e`
- 宣告：`harness/packages/nexus-core/src/todo.ts`

### `MessageContent`

- 摘要：`83556f91e1426d93a783c85d922021907a6000f83973ff4dbb88a736ba682a8d`
- 宣告：`harness/packages/nexus-core/src/nexus-message.ts`

### `UserMessageSource`

- 摘要：`849cfa67ebcd172aeddac67bf8c5b9cac4a59e926d3855c1d4050852167cb7b8`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `GoalRef`

- 摘要：`85244b936675c07eec6bb50ab49a152b9aa4cc292273ea861782986f0f6a5c5c`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `SessionHeaderBuildMetadata`

- 摘要：`88cfba3d5937f2295eed897886ca9de1a79d545ed63dad5838593985f416d009`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `ModelRoute`

- 摘要：`8beb37bbc3881b30a79cd93a67309263b374b2a431d92ec992d4ace26be68ba7`
- 宣告：`harness/packages/nexus-model/src/port.ts`

### `StoredSessionOwner`

- 摘要：`988b31de49ef38c128fa771e5708936d542ff2fdbe61061d90defabe82e6f612`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `SessionTitleSource`

- 摘要：`99175b3cf669f7454fc6351cc756c53714ad09a89b17829645c2bc51473d8794`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `SubagentDescriptorData`

- 摘要：`9968c69067249ac04f269652e93b9d79ce1d441e6919bc5a45a31ae8336f05c1`
- 宣告：`harness/packages/nexus-core/src/subagent-descriptor.ts`

### `SandboxMode`

- 摘要：`a403b2f45c6e9bc18eb2eb6c58926a755baeabf393f2ce125f40aaf9fa7b67b1`
- 宣告：`harness/packages/nexus-core/src/sandbox.ts`

### `RequestSnapshotReason`

- 摘要：`a71c83d8b060a9fb13eb81db4c7e6c070f2197b7e542d2077057b602bb5a0fda`
- 宣告：`harness/packages/nexus-core/src/request-snapshot.ts`

### `JsonlMigrationSource`

- 摘要：`a9eea4bc8c9426fce17ccef7f36b296ad93c8d29c1fb89ac4fa8affd5d333fba`
- 宣告：`harness/apps/harness/src/jsonl-session-store.ts`

### `RequestToolSchema`

- 摘要：`ab45ec53c374da83b0f2d124134cc20fdfac3dd5236bc560c516b26063488b3f`
- 宣告：`harness/packages/nexus-core/src/request-snapshot.ts`

### `QueuedInput`

- 摘要：`af533c94e9d48278ff0944d013c6642d7aca6f859fc067d3b298365f87979ed2`
- 宣告：`harness/packages/nexus-core/src/inbox.ts`

### `LoggedMessage`、`NexusMessage`

- 摘要：`b3fd752b332241ac6e83f571cd6830445ccf7bcae4fc5009da9e2c615dbdb960`
- 宣告：`harness/packages/nexus-core/src/logged-message.ts`、`harness/packages/nexus-core/src/nexus-message.ts`

### `ApprovalOutcome`

- 摘要：`b58588cb72f443f0adc2d68a46a0e1788f5de613417eb84567bfaed830e06b05`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `LlmFailure`

- 摘要：`b6cc26459d44909dc1b256e3c1dbdb0317c26e6292f50090bee94b9f9711a432`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `GoalId`

- 摘要：`ba8dbfac359ea8899cd36661dd3a8bd53d685f87cf6ac6457910e381dbf76e14`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `SessionTitleModelIdentity`

- 摘要：`bce133a152f11e36292a0d7bd5fa39ff4545baf0247b6f4eb52a13bd282a1d23`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `PageContextRef`

- 摘要：`bfb7e7ef6b28b7e8d99d29944340db92cb90896e08061feed8011acb7b182eca`
- 宣告：`harness/packages/nexus-core/src/page-context.ts`

### `ContentBlock`

- 摘要：`c5559c663e38ecdb6d20175e3dad98233ce36c575bc1d94b0550d4f717fbc144`
- 宣告：`harness/packages/nexus-core/src/nexus-message.ts`

### `SessionTitleLlmMessage`

- 摘要：`c643ace74fc0de36504c89468a5b1e0dcc93ceb9b3e693426cb0bc7d080da921`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `MessageFeedbackItem`

- 摘要：`c715da76242d69e3c5c97a2852e39e1fcdca9e524bacba31dc0c8c29a09aae30`
- 宣告：`harness/packages/nexus-core/src/feedback.ts`

### `SessionReferenceSourceEntry`

- 摘要：`c8aab3b7e48e801dab87e24b52803d12a0356eaf43f5a0c3f7d460ace3222886`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`

### `InboxSplice`

- 摘要：`cd2382c17575ad076b29f9a6569746d4dabdc02c417828de354818e52ae2d486`
- 宣告：`harness/packages/nexus-core/src/inbox.ts`

### `RequestHeader`

- 摘要：`d6e025fe722f2185c79659529c2d377df816fb15786d6d45a420e3e831b22721`
- 宣告：`harness/packages/nexus-core/src/request-snapshot.ts`

### `StoredSessionEmbedOrigin`

- 摘要：`dc7d206b96edf2a7776aca81f8d60ef8a053646807330991b9264cae4d1af8ec`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `GoalSnapshot`

- 摘要：`e9c6b08067e874fa005e5bf83be7776819d50e23053f9228e14e7a16ee62066d`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `InboxTarget`

- 摘要：`ed521ed6c530e20b5b1691d58fc8c2d85c22a8f229d5c1cba3823c747a238315`
- 宣告：`harness/packages/nexus-core/src/inbox.ts`

### `GoalBlockReason`

- 摘要：`f004ba2bf293d7c68848db991a77c331f80a3a51dbeccac0004e5713c0903e3b`
- 宣告：`harness/packages/nexus-core/src/goal.ts`

### `StoredSessionPluginRow`

- 摘要：`f075a5ea0f4d4556dcc15ce54e84132e200aa801ece3cd4b780c5545f86f8ce3`
- 宣告：`harness/packages/nexus-core/src/session-store.ts`

### `SessionSeq`

- 摘要：`f6a8e5377dc38c49507efa4861a896c272280b265b36f060ebdf1fc4008a1a49`
- 宣告：`harness/packages/nexus-core/src/session-log.ts`
