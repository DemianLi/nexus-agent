# 工具 schema 目錄

模型實際收到的每個工具的名稱、描述與參數 schema（共 28 個）。**這份檔案由程式產生，不要手改**：

```bash
pnpm --filter @nexus/harness run gen-tool-catalog
```

`harness/apps/harness/src/tool-catalog.test.ts` 在 CI 裡驗它沒有過期；改了工具的名稱、描述或參數，重新產生並一起提交，
review 時就看得到模型看到的字變了什麼。範圍與做法見 `harness/apps/harness/src/tool-catalog.ts` 的檔頭（#442）。

## 基座（deepagents）

零 plugin 組裝時基座與組裝點綁給模型的工具。`grep`、`glob` 列的是給了 `--workspace` 的說法（講 ripgrep 的語意）；沒給時是基座原文。

### `delete`

描述：

```text
Delete a file or directory (recursively). Cannot be undone.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "Absolute path to the file to delete. Must be absolute, not relative."
    }
  },
  "required": [
    "file_path"
  ]
}
```

### `edit_file`

描述：

```text
Replace an exact string in a file. You must read the file before editing; keep its indentation and leave out line-number prefixes.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "Absolute path to the file to edit"
    },
    "old_string": {
      "type": "string",
      "description": "String to be replaced (must match exactly)"
    },
    "new_string": {
      "type": "string",
      "description": "String to replace with"
    },
    "replace_all": {
      "default": false,
      "description": "Whether to replace all occurrences",
      "type": "boolean"
    }
  },
  "required": [
    "file_path",
    "old_string",
    "new_string",
    "replace_all"
  ]
}
```

### `glob`

描述：

```text
Find files (not directories) by path pattern, including hidden and ignored files, in modification-time order (oldest first); skips symlinked directories. Use grep to search contents.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "pattern": {
      "type": "string",
      "description": "Glob pattern to match file paths against (e.g. \"**/*.ts\", \"src/**/*.test.js\"). A pattern with no \"/\" matches the basename at any depth, so \"*\" and \"*.ts\" both search the whole tree; include a separator to anchor the depth."
    },
    "path": {
      "description": "Base directory.",
      "type": "string"
    }
  },
  "required": [
    "pattern"
  ]
}
```

### `grep`

描述：

```text
Search file contents with a ripgrep regular expression (literal under `/conversation_history/`); skips symlinked directories. Use glob for file names, read_file for a file you already know.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "pattern": {
      "type": "string",
      "description": "Regular expression to search for (ripgrep syntax)."
    },
    "path": {
      "default": "/",
      "description": "Base directory.",
      "type": "string"
    },
    "glob": {
      "default": null,
      "description": "One glob filter for which files to search (e.g. \"*.ts\", \"*.{js,jsx}\"). Not a list; negation is not supported.",
      "type": [
        "string",
        "null"
      ]
    },
    "max_count": {
      "default": null,
      "description": "Cap on total matches; truncation is noted.",
      "anyOf": [
        {
          "type": "integer",
          "exclusiveMinimum": 0,
          "maximum": 9007199254740991
        },
        {
          "type": "null"
        }
      ]
    },
    "output_mode": {
      "default": "content",
      "description": "Default content.",
      "type": "string",
      "enum": [
        "files_with_matches",
        "content",
        "count"
      ]
    }
  },
  "required": [
    "pattern",
    "path",
    "glob",
    "max_count",
    "output_mode"
  ]
}
```

### `history_read`

描述：

```text
Read verbatim what a summary replaced, by entry number or segment id (find it with history_search). A page is 16000 characters and gives the next offset.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "entry": {
      "description": "Entry number in the summary <index>.",
      "type": "number"
    },
    "segment": {
      "description": "Segment id from history_search.",
      "type": "number"
    },
    "offset": {
      "description": "Character offset. Default 0.",
      "type": "number"
    }
  }
}
```

### `history_search`

描述：

```text
Find a literal, case-insensitive string in what summaries replaced (not in messages still in context), for history_read.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "description": "Literal string, not a regex."
    },
    "entry": {
      "description": "Entry number in the summary <index>.",
      "type": "number"
    },
    "segment": {
      "description": "Segment id from history_search.",
      "type": "number"
    },
    "limit": {
      "description": "Default 20, max 100.",
      "type": "number"
    }
  },
  "required": [
    "query"
  ]
}
```

### `ls`

描述：

```text
List the direct entries of one directory. Use glob to find files by name, grep to search contents.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "path": {
      "default": "/",
      "description": "Directory path to list (default: /)",
      "type": "string"
    }
  },
  "required": [
    "path"
  ]
}
```

### `read_file`

描述：

```text
Read a file. By default, it reads up to 2000 lines; page long files with offset/limit. To find which file or line has something, use grep. Each line is its number, a tab, then the content: never copy the number or tab into `write_file` or `edit_file` strings. For images and PDFs pass `file_path` only.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "Absolute path to the file to read"
    },
    "offset": {
      "default": 0,
      "description": "Line offset to start reading from (0-indexed)",
      "type": "number"
    },
    "limit": {
      "type": "number",
      "description": "Maximum number of lines to return. Defaults to 2000."
    }
  },
  "required": [
    "file_path",
    "offset"
  ]
}
```

### `task`

描述：

```text
Launch an ephemeral subagent to handle a complex, multi-step task in an isolated context window.

Available agent types and the tools they have access to:
- general-purpose: General-purpose agent for researching complex questions, searching for files and content, and executing multi-step tasks. When you are searching for a keyword or file and are not confident that you will find the right match in the first few tries use this agent to perform the search for you. This agent has access to all tools as the main agent.

Specify subagent_type to select the agent. Usage notes:
- Launch multiple agents concurrently when their tasks are independent, using a single message with multiple tool calls.
- Each invocation is stateless: the agent sees only the prompt you give it and returns a single final report. Put full detail in the prompt and state exactly what it should return.
- The agent's report is not shown to the user; relay a summary yourself.
- Tell the agent whether to create content, analyze, or only research, since it cannot see the user's intent.
- If an agent's description says to use it proactively, do so without waiting to be asked.
- When only general-purpose is available, use it for any complex, context-heavy task; it has the same capabilities as the main agent.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "description": {
      "type": "string",
      "description": "The task to execute with the selected agent"
    },
    "subagent_type": {
      "type": "string",
      "description": "Name of the agent to use. Available: general-purpose"
    }
  },
  "required": [
    "description",
    "subagent_type"
  ]
}
```

### `write_file`

描述：

```text
Create a file, or replace all of it. To change part of an existing file use edit_file.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "Absolute path where the file should be written. Must be absolute, not relative."
    },
    "content": {
      "type": "string",
      "description": "The text content to write to the file. This parameter is required."
    }
  },
  "required": [
    "file_path",
    "content"
  ]
}
```

## 組裝點（harness）

出廠組裝多綁的、不經 plugin 註冊點的工具。

### `copy_file`

描述：

```text
Copy a file byte for byte. Use instead of read_file then write_file when the content stays the same.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "source_path": {
      "type": "string",
      "description": "File to copy."
    },
    "destination_path": {
      "type": "string",
      "description": "New path; must not exist."
    }
  },
  "required": [
    "source_path",
    "destination_path"
  ]
}
```

### `request_sandbox_escalation`

描述：

```text
Only after the sandbox blocked a file change that needs wider access: ask the user to approve it, then retry exactly that operation once. If rejected, do not write elsewhere; ask why.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "The blocked file, written as in the blocked call."
    },
    "sandbox_permissions": {
      "type": "string",
      "enum": [
        "workspace-write"
      ],
      "description": "Narrowest level that suffices."
    },
    "justification": {
      "type": "string",
      "description": "One sentence for the approver, in their language: why this needs wider access."
    }
  },
  "required": [
    "file_path",
    "sandbox_permissions",
    "justification"
  ]
}
```

## 組裝點（harness）· 背景續行子代理（serve 出廠）

`serve` 出廠就是背景續行（`cordis.yml` 的 `background-subagents` 是 `continuable`）：模型看到的委派工具是 `subagent`，沒有基座的 `task`；CLI 不給這一組，委派用 `task`（列在基座那一節）。

### `interrupt_agent`

描述：

```text
Ask a subagent to stop its current work, without waiting. Its own subagents keep running.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "agent_id": {
      "type": "string",
      "description": "A child or deeper descendant."
    }
  },
  "required": [
    "agent_id"
  ]
}
```

### `list_agents`

描述：

```text
List your subagents: id, label, status (running or inactive). You are told when one finishes; do not poll.
```

參數：

```json
{
  "type": "object",
  "properties": {}
}
```

### `send_message`

描述：

```text
Send a message to an agent: it gets it at its next step, or starts a turn if idle. Returns only delivery.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "agent_id": {
      "type": "string",
      "description": "Your background subagent, or your parent if you are a continuable child."
    },
    "message": {
      "type": "string"
    }
  },
  "required": [
    "agent_id",
    "message"
  ]
}
```

### `subagent`

描述：

```text
Delegate a multi-step task to a subagent with its own context. It sees only your prompt: give full detail and say what to return. Relay its result yourself.

Agent types:
- general-purpose: Research and multi-step work, with your tools.

Subagents run in the background unless `run_in_background` is false.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "description": {
      "type": "string"
    },
    "subagent_type": {
      "type": "string",
      "description": "An agent type listed above."
    },
    "run_in_background": {
      "description": "Default true: returns an id at once. false waits for the result.",
      "type": "boolean"
    }
  },
  "required": [
    "description",
    "subagent_type"
  ]
}
```

#### 選配打開之後的版本（出廠關著）

描述：

```text
Delegate a multi-step task to a subagent with its own context. It sees only your prompt: give full detail and say what to return. Relay its result yourself.

Agent types:
- general-purpose: Research and multi-step work, with your tools.

Subagents run in the background unless `run_in_background` is false.

`model` and `reasoning_effort` are optional and need `run_in_background` true; see list_subagent_models.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "description": {
      "type": "string"
    },
    "subagent_type": {
      "type": "string",
      "description": "An agent type listed above."
    },
    "run_in_background": {
      "description": "Default true: returns an id at once. false waits for the result.",
      "type": "boolean"
    },
    "model": {
      "description": "Model id from list_subagent_models. Omit to keep yours.",
      "type": "string"
    },
    "reasoning_effort": {
      "description": "Reasoning effort for that model. Omit for its default.",
      "type": "string"
    }
  },
  "required": [
    "description",
    "subagent_type"
  ]
}
```

## 組裝點（harness）· 選配（出廠關著）

出廠關著，設定打開才有（`subagent-model-selection` 的授權清單，#877）：新增這一個工具；同時 `subagent` 會多出選模型的兩格，那個版本接在 `subagent` 底下。

### `list_subagent_models`

描述：

```text
List the models a subagent may use, without changing your own. Call with no arguments to list the authorized models, or with `model` to see the reasoning efforts of that exact model. Use the returned ids with the `model` and `reasoning_effort` fields of the subagent tool.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "model": {
      "description": "Exact model id to inspect. Omit to list the authorized models.",
      "type": "string"
    }
  }
}
```

## ask-user

plugin，套件 harness/packages/nexus-plugin-ask-user

### `ask_user_question`

描述：

```text
Ask the user when you need a decision, a choice between options, or information you cannot get yourself. Do not guess.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "questions": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "question": {
            "type": "string"
          },
          "header": {
            "type": "string"
          },
          "options": {
            "description": "Choices. Put your recommendation first and end its label with 「（推薦）」.",
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "label": {
                  "type": "string"
                },
                "description": {
                  "type": "string"
                }
              },
              "required": [
                "label"
              ]
            }
          },
          "multi_select": {
            "description": "Allow several choices.",
            "type": "boolean"
          }
        },
        "required": [
          "id",
          "question"
        ]
      }
    }
  },
  "required": [
    "questions"
  ]
}
```

## diagram

plugin，套件 harness/packages/nexus-plugin-diagram

### `diagram`

描述：

```text
Draw a diagram shown in your reply.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "type": {
      "type": "string",
      "enum": [
        "flow",
        "tree",
        "bar",
        "line",
        "pie",
        "timeline",
        "sequence",
        "gantt"
      ]
    },
    "title": {
      "type": "string"
    },
    "data": {
      "type": "object"
    }
  },
  "required": [
    "type",
    "title",
    "data"
  ]
}
```

## echo

plugin，套件 harness/packages/nexus-plugin-echo。**出廠停用**，patch 寫 `disabled: false` 才有。

### `echo`

描述：

```text
Echo a message back unchanged, to check that tools are wired.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "message": {
      "type": "string",
      "description": "The message."
    }
  },
  "required": [
    "message"
  ]
}
```

## goal

plugin，套件 harness/packages/nexus-plugin-goal。**出廠停用**，patch 寫 `disabled: false` 才有。

### `create_goal`

描述：

```text
Set the session's one long-running objective when the user's current request is one, in any language. Not for single-turn work.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "objective": {
      "type": "string",
      "description": "The completion objective."
    },
    "max_goal_rounds": {
      "description": "Optional positive safe-integer limit on automatic continuation rounds.",
      "type": "number"
    }
  },
  "required": [
    "objective"
  ]
}
```

### `get_goal`

描述：

```text
Read the session goal: id, revision, objective, phase, round cap, rounds used and blocker; {"goal":null} if none. Call before update_goal. A resumed session disarms an active goal: use update_goal resume when the user asks to continue.
```

參數：

```json
{
  "type": "object",
  "properties": {}
}
```

### `update_goal`

描述：

```text
Update the goal, with goal_id and revision from get_goal. complete only when it is actually achieved. blocked only for a concrete condition you put in blocked_reason; difficulty, uncertainty or remaining work is not blocked. In continuation rounds, only after the same condition persisted 3 rounds in a row. edit, pause and resume need a direct user request.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "goal_id": {
      "type": "string",
      "description": "From get_goal."
    },
    "revision": {
      "type": "number",
      "description": "From get_goal."
    },
    "action": {
      "type": "string",
      "enum": [
        "edit",
        "pause",
        "resume",
        "complete",
        "blocked"
      ]
    },
    "objective": {
      "description": "New objective; edit only.",
      "type": "string"
    },
    "max_goal_rounds": {
      "description": "New round cap; edit only.",
      "type": "number"
    },
    "blocked_reason": {
      "description": "The blocking condition; blocked only.",
      "type": "string"
    }
  },
  "required": [
    "goal_id",
    "revision",
    "action"
  ]
}
```

## plan-mode

plugin，套件 harness/packages/nexus-plugin-plan-mode

### `exit_plan_mode`

描述：

```text
Plan mode only: submit your plan for review. If approved, execute it from your next step; otherwise the result carries feedback — revise and resubmit.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "plan": {
      "type": "string",
      "description": "The full Markdown plan, starting with a # title that names it."
    }
  },
  "required": [
    "plan"
  ]
}
```

## present

plugin，套件 harness/packages/nexus-plugin-present

### `present`

描述：

```text
Declare existing files as final deliverables when the user needs a separate file, such as an Office document; otherwise answer in your reply.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "files": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Existing file; relative paths start at the working directory."
          },
          "description": {
            "description": "Short description, in their language.",
            "type": "string"
          }
        },
        "required": [
          "path"
        ]
      },
      "description": "Usually 1-2 deliverables; at most 4."
    }
  },
  "required": [
    "files"
  ]
}
```

## quickjs

plugin，套件 harness/packages/nexus-plugin-quickjs

### `run_javascript`

描述：

```text
在一個隔離的 QuickJS 直譯器裡求值一段 JavaScript，回傳最後一個運算式的值。VM 裡沒有檔案系統、沒有網路、沒有 require / import / process，只有標準的 ECMAScript。執行超過 1000 毫秒會被中斷。
```

參數：

```json
{
  "type": "object",
  "properties": {
    "code": {
      "type": "string",
      "description": "要求值的 JavaScript。最後一個運算式的值就是回傳值。"
    }
  },
  "required": [
    "code"
  ]
}
```

## submit-record

plugin，套件 harness/packages/nexus-plugin-submit-record。**出廠停用**，patch 寫 `disabled: false` 才有。

### `submit_record`

描述：

```text
Append one record as a row of a CSV file. Ask with ask_user_question for any missing field; never invent or leave one blank. It needs human approval; if rejected, do not retry at another path — ask why.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "Absolute path, e.g. \"/visitors.csv\". Created if missing."
    },
    "record": {
      "type": "object",
      "propertyNames": {
        "type": "string"
      },
      "additionalProperties": {
        "type": "string"
      },
      "description": "Column name to value (strings); names must match the file header."
    }
  },
  "required": [
    "file_path",
    "record"
  ]
}
```

## todo

plugin，套件 harness/packages/nexus-plugin-todo

### `todo_write`

描述：

```text
Record the task list for multi-step work; skip it for single-step tasks. Every call REPLACES the whole list. Mark what you are working on `in_progress` (several at once only when they really run in parallel). Mark a todo `completed` as soon as it is done.
```

參數：

```json
{
  "type": "object",
  "properties": {
    "todos": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "content": {
            "type": "string"
          },
          "status": {
            "type": "string",
            "enum": [
              "pending",
              "in_progress",
              "completed"
            ]
          }
        },
        "required": [
          "content",
          "status"
        ]
      }
    }
  },
  "required": [
    "todos"
  ]
}
```
