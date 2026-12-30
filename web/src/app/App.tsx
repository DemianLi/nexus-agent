import { sessionStatsOf, tokenUsageOf } from '@nexus/wire';
import type { SlashDescriptor, WireClient } from '@nexus/wire';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { toast } from 'sonner';

import {
  AppSidebar,
  ArchivedBanner,
  useThreadDirectory,
  forkThread,
  renameThread,
  useAcceptedTitles,
  useThreadManagement,
  isArchivedThread,
  type ThreadManagement,
  type ThreadDirectory,
  newConversationTarget,
  readThreadListing,
  forgetThread,
  recallThread,
  rememberThread,
  type ThreadChoice,
  FORK_FAILED_TEXT,
  FORK_RENAME_FAILED_TEXT,
  forkSupported,
  increasedForkTitle,
  documentTitle,
  headerTitle,
  PRODUCT_TITLE,
} from '@/features/threads';
import {
  Composer,
  inputPlaceholder,
  useAgentMention,
  resolveSubmitMode,
  runningSendHint,
} from '@/features/composer';
import {
  ContextMeter,
  SessionUsage,
  createSubagentUsageLoader,
  useSessionIdentity,
} from '@/features/cost';
import {
  ModelSeat,
  MODEL_SELECT_FAILED,
  PermissionSeat,
  MODEL_SELECTION_PROJECTION,
  useModelSeat,
  PERMISSIONS_PROJECTION_KEY,
  usePermissionSeat,
  MODEL_COMMAND,
  parseModelLine,
  permissionLocked,
} from '@/features/seats';
import { ConversationBody, formatLastActivity, useFreshItems } from '@/features/transcript';
import type { ReplayEnd } from '@/features/transcript';
import { ConversationFeedbackDialog, useFeedback } from '@/features/feedback';
import { FEEDBACK_COMMAND_LINE } from '@/shared/connection/command-line';
import { ConversationStatus, McpWaitingLine, PendingSwap } from '@/features/status';
import { renderPendingActions, renderPendingPanel } from '@/app/pending-panels';
import { renderSubagentEntry } from '@/app/subagent-entry';
import { GoalBar } from '@/features/goal';
import { PlanChip, usePlanLibrary } from '@/features/plan';
import {
  QueueDock,
  canRunSlash,
  canSendText,
  namesCommand,
  steerableItems,
  canSteerQueue,
  steerAll,
  STEER_FAILED_TEXT,
  STEER_UNAVAILABLE_TEXT,
  pendingSteers,
} from '@/features/queue';
import {
  RightSidebarPanel,
  RightSidebarProvider,
  RightSidebarToggle,
} from '@/app/right-sidebar/right-sidebar';
import { useSubagentControl, TodoPanel } from '@/features/tool';
import { TopBarActions } from '@/app/top-bar';
import { UsageDialog } from '@/app/usage/dialog';
import { Toaster } from '@/components/ui/sonner';
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar';
import { SkipLink } from '@/shared/blocks/skip-link';
import { useConversation } from '@/shared/connection/use-conversation';
import { THREAD_DELETED_TEXT } from '@/shared/connection/refusal-text';
import { SM_BREAKPOINT, useMinWidth } from '@/shared/lib/use-min-width';
import { useThemePreference } from '@/shared/lib/use-theme-preference';
import { agentBaseUrl, createAgentConnection } from '@/shared/connection/agent';
import type { AgentConnection } from '@/shared/connection/agent';
import {
  LOGIN_URL,
  clearArrival,
  peekArrival,
  replaceLocation,
  stashExpired,
  useBfcacheReload,
} from '@/features/account';
import { useAccountAdminAccess } from '@/features/account-admin';
import { useMcpAdminAccess } from '@/features/mcp-admin';
import { createChangesStores } from '@/features/changes';
import { createDeliverableDownloader, createDeliverableFileStore } from '@/features/deliverable';
import { createThreadEventsSource, createTrajectoryPuller } from '@/features/trace';
import { stoppedOnQuestion } from '@/features/question';
import { pendingAsker } from '@/features/approval';
import {
  serverSupportsAttachments,
  prepareAttachments,
  useDraftAttachments,
  useUploads,
  createAttachmentImageSource,
} from '@/features/attachments';
import { connectionStall } from '@/shared/connection/stall';
import { randomUuid } from '@/shared/lib/uuid';
import { reportDetail, reportTitle, useSubmit } from '@/features/submit';
import type { SubmitReport } from '@/features/submit';

export { STOP_QUESTIONS_LABEL } from '@/app/pending-panels';
export { inputPlaceholder } from '@/features/composer';

/** 光打名字就另有動作的命令（`/feedback` 開回饋框，見 `use-conversation` 的 `send`）。 */
const DECORATED_COMMANDS: ReadonlySet<string> = new Set([
  FEEDBACK_COMMAND_LINE.slice(1),
  MODEL_COMMAND,
]);

/** `/` 選單裡的 `/model`：客戶端自己攔，模型座存在時才加進去。 */
const MODEL_SLASH: SlashDescriptor = {
  name: MODEL_COMMAND,
  description: '切換模型與推理強度（從下一步生效）。',
};

/** 送出沒成時用 toast 講：沒送出去是錯誤、不確定有沒有送到是警告、取消上傳只是一則訊息。 */
function reportToast(report: SubmitReport | undefined): void {
  if (report === undefined) return;
  const options = { description: reportDetail(report) };
  if (report.kind === 'cancelled') toast(reportTitle(report), options);
  else if (report.kind === 'uncertain') toast.warning(reportTitle(report), options);
  else toast.error(reportTitle(report), options);
}

/** 對話區（`<main>`）的 id：跳過連結的目標。 */
const CONVERSATION_ID = 'conversation';
const SKIP_TO_CONVERSATION = '跳到對話';

export function App({
  client,
  connect = createAgentConnection,
  adminFetch,
}: {
  client?: WireClient;
  /**
   * 沒注入 `client` 時怎麼開連線；預設是 {@link createAgentConnection}。`onSignedOut` 是登入失效（請求回 401），App 把草稿暫存起來、導回登入頁。
   * 測試注入假的連線，自己決定什麼時候叫它。
   */
  connect?: (hooks: { readonly onSignedOut: () => void }) => AgentConnection;
  adminFetch?: typeof globalThis.fetch;
} = {}) {
  const [choice, setChoice] = useState(() => {
    const arrival = peekArrival();
    if (arrival?.accountChanged === true) forgetThread();
    if (arrival?.restore !== undefined) {
      return { threadId: arrival.restore.threadId, origin: 'recalled' as const };
    }
    return recallThread();
  });
  useEffect(() => {
    rememberThread(choice.threadId);
  }, [choice.threadId]);
  const signedOutNow = useRef(false);
  const liveDraft = useRef<() => string>(() => '');
  const liveThread = useRef(choice.threadId);
  useEffect(() => {
    liveThread.current = choice.threadId;
  }, [choice.threadId]);
  const signOut = useCallback(() => {
    if (signedOutNow.current) return;
    signedOutNow.current = true;
    stashExpired({ threadId: liveThread.current, draft: liveDraft.current() });
    replaceLocation(LOGIN_URL);
  }, []);
  // 一個 App 一個 client：清單與對話走同一條線。放在這裡而不是 hook 裡，是因為清單不屬於任何一條 thread。
  const connection = useMemo<AgentConnection>(
    () =>
      client === undefined
        ? connect({ onSignedOut: signOut })
        : { client, renewStreams: () => undefined },
    [client, connect, signOut],
  );
  const adminAccess = useAccountAdminAccess(adminFetch);
  const mcpAccess = useMcpAdminAccess(adminFetch);
  const [usageOpen, setUsageOpen] = useState(false);
  const usageButton = useRef<HTMLButtonElement>(null);
  const fetchProps = adminFetch === undefined ? {} : { fetch: adminFetch };
  const topBarActions = (
    <TopBarActions
      admin={adminAccess}
      mcp={mcpAccess}
      {...fetchProps}
      onOpenUsage={() => setUsageOpen(true)}
      usageButton={usageButton}
      onSignedOut={signOut}
    />
  );
  const wire = connection.client;
  // 登出之後按上一頁：bfcache 端回來的整頁重新載入，serve 再轉去登入頁。
  useBfcacheReload();
  const [theme] = useThemePreference();
  // 清單與每一列的即時狀態也在 thread 外面：換一條不重開全域下行，「跑完沒看」不歸零。
  const directory = useThreadDirectory(wire, choice.threadId);
  // 釘選、封存、改名也在 thread 外面：換一條不歸零。列表沒帶兩個集合（server 還沒實作）時是 `undefined`，
  // 側欄什麼都不多畫。
  // server 受理過的標題：側欄改名與分叉的改名共用一份，所以提到 App，再交給會話管理。
  const acceptedTitles = useAcceptedTitles();
  const baseManagement = useThreadManagement(wire, directory, acceptedTitles);
  const currentThread = useRef(choice.threadId);
  useEffect(() => {
    currentThread.current = choice.threadId;
  }, [choice.threadId]);
  const leaveDeleted = useRef<(threadId: string) => void>(() => undefined);
  /**
   * 刪掉的是目前這條：去「新對話」。不看這個分頁講過話沒有——這條已經不在了，留在原地只會對著搬走的檔案。
   * 刪除送出之後人自己換到別條的話不拉回來（後按的贏，同 `newConversation`）。
   */
  const threadManagement = useMemo(() => {
    const deletion = baseManagement?.deletion;
    if (baseManagement === undefined || deletion === undefined) return baseManagement;
    return {
      ...baseManagement,
      deletion: {
        ...deletion,
        onDelete: async (threadId: string) => {
          const ticket = navigation.current;
          const failure = await deletion.onDelete(threadId);
          if (
            failure === undefined &&
            threadId === currentThread.current &&
            navigation.current === ticket
          ) {
            leaveDeleted.current(threadId);
          }
          return failure;
        },
      },
    };
  }, [baseManagement]);
  // 換 thread 有三條路（「新對話」、從清單點一條、分叉），**後按的那一下贏**：「新對話」要先讀清單，讀回來之前人已經從清單
  // 點了別條的話，晚到的結果不能把人拉回去。讀清單期間再按一次「新對話」不另開一次（dsh `connectWorkspace` 的
  // `connecting`）——兩次讀到的是同一份清單，只會換一次。
  const navigation = useRef(0);
  const connecting = useRef(false);
  // 清單讀回來的那一刻才挑，要用那時的有效空白，不是按下去那一刻的（讀清單要好幾秒，這段時間全域下行照樣在推）。
  const blankOf = useRef(directory.blankOf);
  useEffect(() => {
    blankOf.current = directory.blankOf;
  }, [directory.blankOf]);

  /**
   * 「新對話」（[#313](https://github.com/DemianLi/nexus-agent/issues/313)）：目前這條還是空白就留在原地，否則
   * 拿清單上一條空白會話，都沒有才開新的。重用的那一條也是 `fresh`——它是空的，沒有「之前的對話」可講。
   *
   * @param engaged - 這個分頁在目前這條上講過話了（判準見 `ConversationView`）。
   */
  const newConversation = (engaged: boolean): void => {
    if (!engaged || connecting.current) return;
    goToNewConversation(choice.threadId);
  };

  /** 「新對話」的後半：讀清單、挑一條空白的或開新的。`current` 是要離開的那一條，不會被挑中。 */
  const goToNewConversation = (current: string): void => {
    connecting.current = true;
    navigation.current += 1;
    const ticket = navigation.current;
    void readThreadListing(wire)
      .then((listing) => {
        if (navigation.current !== ticket) return;
        const target = newConversationTarget(listing, current, blankOf.current);
        setChoice({
          threadId: target.kind === 'reuse' ? target.threadId : randomUuid(),
          origin: 'fresh',
        });
      })
      .finally(() => {
        connecting.current = false;
      });
  };

  useEffect(() => {
    leaveDeleted.current = goToNewConversation;
  });

  // 分叉送出去到回應之前：所有分支鈕都按不了。ref 擋同一個 tick 裡的第二下，state 讓按鈕畫成按不了。
  const forkingNow = useRef(false);
  const [forking, setForking] = useState(false);
  const directoryRef = useRef(directory);
  useEffect(() => {
    directoryRef.current = directory;
  }, [directory]);

  /**
   * 從 `messageId` 那則回覆分出一條新對話，照 dsh `ui-chat/src/client/apply.ts:285-295` 的 `forkAt` 與
   * `client/sessions/service.ts:459-483` 的 `fork({ increaseTitle: true })`：分好了先把佔位放進清單，來源有標題就把子 thread
   * 改成遞增的名字，再切過去。**流程在 `App`**：切過去之後 `ConversationView` 整個重掛，流程不能跟著它卸掉。
   *
   * 與 dsh 不同的兩處（卡面拍板）：分不出去時用 toast 講原因（dsh 不出聲，使用者按了沒反應會以為沒按到）；改名失敗時子 thread 照樣
   * 切過去、toast 講改名失敗（dsh 拋出、留在原畫面）。途中人自己換到別條的話，佔位與改名照做，但不把人拉回來（後按的贏）。
   *
   * @param liveTitle - 來源這條即時推來的標題（`ConversationState.title`）。
   */
  const forkConversation = (source: string, messageId: string, liveTitle: string | null): void => {
    if (forkingNow.current) return;
    forkingNow.current = true;
    setForking(true);
    const ticket = navigation.current;
    void (async () => {
      try {
        const forked = await forkThread(wire, source, messageId);
        if ('message' in forked) {
          toast.error(FORK_FAILED_TEXT, { description: forked.message });
          return;
        }
        const child = forked.threadId;
        const listing = directoryRef.current.listing;
        directoryRef.current.addPlaceholder({
          threadId: child,
          updatedAt: Date.now(),
          running: false,
          blank: true,
          parentThreadId: source,
        });
        // 來源的標題：畫面上那一列寫的那個——即時推來的、剛改名頂著的、清單上的，依序。都沒有就不改名（dsh 同）。
        const sourceTitle =
          (liveTitle === '' ? null : liveTitle) ??
          acceptedTitles.renamed.get(source) ??
          (listing.kind === 'ok'
            ? listing.result.items.find((item) => item.threadId === source)?.title
            : undefined);
        if (sourceTitle !== undefined && sourceTitle !== null && sourceTitle !== '') {
          const renamed = await renameThread(wire, child, increasedForkTitle(sourceTitle));
          if ('message' in renamed) {
            toast.error(FORK_RENAME_FAILED_TEXT, { description: renamed.message });
          } else {
            acceptedTitles.accept(child, renamed.title);
          }
        }
        if (navigation.current !== ticket) return;
        navigation.current += 1;
        setChoice({
          threadId: child,
          origin: 'forked',
          forkedFrom: {
            threadId: source,
            ...(sourceTitle === undefined || sourceTitle === null || sourceTitle === ''
              ? {}
              : { title: sourceTitle }),
          },
        });
      } finally {
        forkingNow.current = false;
        setForking(false);
      }
    })();
  };

  // **換 thread 就整個重掛。** 只換 `threadId` 的話 hook 會重開下行，但上一條的 transcript、
  // 錯誤與命令清單都還留在它的 state 裡——畫面會把兩條 thread 混成一條。從清單切過去也走這一條（#261 的重掛）。
  // 側欄的開關放在 thread 外面：換一條不會把收起來的側欄又打開。
  return (
    <SidebarProvider className="h-svh">
      {/* 第一個 Tab 停點：跳過左側欄（§8）。放在換 thread 會重掛的那一層外面。 */}
      <SkipLink targetId={CONVERSATION_ID}>{SKIP_TO_CONVERSATION}</SkipLink>
      <ConversationView
        key={choice.threadId}
        client={wire}
        directory={directory}
        threadManagement={threadManagement}
        threadId={choice.threadId}
        origin={choice.origin}
        {...(choice.forkedFrom === undefined ? {} : { forkedFrom: choice.forkedFrom })}
        forking={forking}
        {...(forkSupported(directory.listing)
          ? {
              onFork: (messageId: string, liveTitle: string | null) =>
                forkConversation(choice.threadId, messageId, liveTitle),
            }
          : {})}
        onNewConversation={newConversation}
        signedOutNow={signedOutNow}
        liveDraft={liveDraft}
        topBarActions={topBarActions}
        onSwitch={(threadId) => {
          navigation.current += 1;
          setChoice({ threadId, origin: 'listed' });
        }}
      />
      {adminAccess && (
        <UsageDialog
          open={usageOpen}
          onOpenChange={setUsageOpen}
          finalFocus={usageButton}
          {...fetchProps}
          onSignedOut={signOut}
        />
      )}
      {/* 核准面板沒有出路時的「停止這一輪」（#408）講一聲。主題跟著切換鈕走。 */}
      <Toaster theme={theme} position="top-center" />
    </SidebarProvider>
  );
}

/** ghost 鈕在展開時會上底色，這顆蓋掉：外觀不變，hover 照舊。 */
function LeftSidebarTrigger() {
  const { isMobile, openMobile, state } = useSidebar();
  return (
    <SidebarTrigger
      aria-expanded={isMobile ? openMobile : state === 'expanded'}
      className="size-11 rounded-md aria-expanded:bg-transparent aria-expanded:hover:bg-muted lg:size-9 dark:aria-expanded:hover:bg-muted/50"
    />
  );
}

function ConversationView({
  client,
  directory,
  threadManagement,
  threadId,
  origin,
  forkedFrom,
  forking,
  onFork,
  onNewConversation,
  signedOutNow,
  liveDraft,
  topBarActions,
  onSwitch,
}: {
  readonly client: WireClient;
  readonly directory: ThreadDirectory;
  readonly threadManagement: ThreadManagement | undefined;
  readonly threadId: string;
  readonly origin: ThreadChoice['origin'];
  readonly forkedFrom?: ThreadChoice['forkedFrom'];
  /** 分叉送出去了、回應還沒到。 */
  readonly forking: boolean;
  /** 沒給就不畫分支鈕：這台 server 沒接落盤（#1964，`forkSupported`）。 */
  readonly onFork?: (messageId: string, liveTitle: string | null) => void;
  readonly onNewConversation: (engaged: boolean) => void;
  readonly signedOutNow: RefObject<boolean>;
  readonly liveDraft: RefObject<() => string>;
  /** 頂列右邊跟對話無關的那幾顆。 */
  readonly topBarActions: ReactNode;
  readonly onSwitch: (threadId: string) => void;
}) {
  // 回饋要 `connections` 與狀態列，核心要「開回饋對話框」：兩邊互相要，靠 ref 接，不讓兩個檔互相 import。
  const openFeedbackDialog = useRef<() => void>(() => undefined);
  const conversation = useConversation({
    client,
    threadId,
    onFeedbackCommand: () => openFeedbackDialog.current(),
  });
  const feedback = useFeedback({
    client,
    threadId,
    connections: conversation.connections,
    setStatusLine: conversation.setStatusLine,
  });
  openFeedbackDialog.current = feedback.openSessionDialog;
  // 模型座：伺服器沒實作（`not_supported`）或還在讀就是 `null`，座位與 `/model` 一起沒有。
  const modelSeat = useModelSeat(
    client,
    threadId,
    conversation.state.projections[MODEL_SELECTION_PROJECTION],
    conversation.connections,
  );
  const [modelOpen, setModelOpen] = useState(false);
  // 權限座：目錄回 `not_supported` 或投影沒送來就是 `null`，座位整個沒有。
  const permissionSeat = usePermissionSeat(
    client,
    threadId,
    conversation.state.projections[PERMISSIONS_PROJECTION_KEY],
    conversation.connections,
  );
  // 改動的摘要與比較都快取到這條 thread 的畫面卸掉（換 thread 整個重掛，#443）。
  const changes = useMemo(
    () => createChangesStores({ threadId, baseUrl: agentBaseUrl() }),
    [threadId],
  );
  // 交付檔的頁同理快取到畫面卸掉為止（#452 第二刀）。
  const deliverableFiles = useMemo(
    () => createDeliverableFileStore({ threadId, baseUrl: agentBaseUrl() }),
    [threadId],
  );
  // `@` 的候選綁在這條 thread 上；要穩定，輸入框每換一次就重查一次。
  const fileReferences = useCallback(
    (query: string, signal: AbortSignal) => client.fileReferences(threadId, query, signal),
    [client, threadId],
  );
  // `@` 的會話與子代理候選同樣綁在這條 thread 上（候選裡不含它自己）。
  const sessionReferences = useCallback(
    (query: string, signal: AbortSignal) => client.sessionReferences(threadId, query, signal),
    [client, threadId],
  );
  // 人的泡泡裡的會話引用：清單上有的（同專案的主會話）點了切過去，其餘只顯示。
  const subagentControl = useSubagentControl({
    client,
    threadId,
    status: conversation.state.subagentStatus,
    pending: conversation.state.subagentPending,
    connected: conversation.connected,
    stall: connectionStall(conversation),
    renderEntry: renderSubagentEntry,
    entries: conversation.state.entries,
  });
  // 這條在別處被刪了：重抓列表，側欄的那一列跟著消失，「最近刪除」跟著列表重讀，拒絕文字指的復原入口才在。
  const { refresh: refreshDirectory } = directory;
  const deletedElsewhere = conversation.refusal === THREAD_DELETED_TEXT;
  useEffect(() => {
    if (deletedElsewhere) refreshDirectory();
  }, [deletedElsewhere, refreshDirectory]);
  // 這條講過話了、清單上卻沒有它：先回來的那份清單比它落盤早，線沒重接、側欄沒重開就不會再抓，側欄會一直漏列它。
  // 清單之外已有一列（推來的新增或分叉的佔位，#2988）就不缺；沒有才重抓一次。重抓回來還是沒有，`missingHere` 不變，不會一直抓。
  const missingHere =
    directory.listing.kind === 'ok' &&
    (conversation.state.entries.length > 0 || Boolean(conversation.state.title)) &&
    !directory.listing.result.items.some((item) => item.threadId === threadId) &&
    !directory.placeholders.some((item) => item.threadId === threadId);
  useEffect(() => {
    if (missingHere) refreshDirectory();
  }, [missingHere, refreshDirectory]);
  const sessionLinks = useMemo(() => {
    const listed =
      directory.listing.kind === 'ok'
        ? new Set(directory.listing.result.items.map((item) => item.threadId))
        : new Set<string>();
    return {
      openable: (sessionId: string) => sessionId !== threadId && listed.has(sessionId),
      open: onSwitch,
    };
  }, [directory.listing, threadId, onSwitch]);
  // 側欄按內容搜：不分哪一條，搜的是整個清單。參照要穩，側欄靠它決定要不要重問。
  const searchThreads = useCallback(
    (query: string, signal: AbortSignal) => client.searchThreads(query, signal),
    [client],
  );
  // 下載沒有快取（#452 第三刀）——它是一次性的副作用，留著等於把整份檔擱在記憶體裡。
  // 仍然綁 `threadId`：座標只在自己那條 thread 上有意義。
  const deliverableDownload = useMemo(
    () => createDeliverableDownloader({ threadId, baseUrl: agentBaseUrl() }),
    [threadId],
  );
  // **這個分頁在這條上講過話沒有**，決定「新對話」要不要留在原地。照 dsh `Session.handleBlank` 的鏡像：
  // 畫面上有東西（自己送出的話、重播回來的歷史、目標排的輪次）就不是空白，斜線命令不算——它不起一輪。
  // **送出了、人話還沒折進來也算**（`attempted`，#1600）：不然那一個來回裡按「新對話」會留在原地，要按第二次。
  // **判準看自己的畫面，不看清單**：清單是冷讀磁碟，還沒落盤的這一條根本不在上面。
  // **歷史還沒折完（`connected` 還沒翻）就當成講過**：那時分不出來，而這顆按鈕是停在核准點、連不上的 thread
  // 唯一的出口——寧可多開一條，也不能把人留在原地。
  const engaged =
    !conversation.connected || conversation.attempted || conversation.state.entries.length > 0;
  const title = conversation.state.title;
  const heading = headerTitle(
    title,
    conversation.state.entries.length === 0,
    conversation.connected,
  );
  // 瀏覽器分頁標題：照 dsh `DocumentTitle`，卸掉時還原成產品名。
  useEffect(() => {
    document.title = documentTitle(title);
    return () => {
      document.title = PRODUCT_TITLE;
    };
  }, [title]);
  // 草稿附件。伺服器不收附件時不傳給輸入框，整個功能不出現；上傳與送出帶收據等 #732 的連線協定。
  const draftAttachments = useDraftAttachments((messages) => {
    toast.error('有附件沒加進來', { description: messages.join('\n') });
  });
  // 上傳的進度與取消：卡片上的進度條、取消鈕。
  const uploads = useUploads();
  // 已送出的圖讀回來畫縮圖：一條 thread 一份，換 thread 整個重掛，卸載時放掉 blob URL。
  const imageSource = useMemo(
    () => createAttachmentImageSource(client, threadId),
    [client, threadId],
  );
  useEffect(() => () => imageSource.dispose(), [imageSource]);
  // `@子代理` 提及（#328 第 2 項）：這一輪委派給誰，一句話最多一個。清單由 server 給（`subagent.list`），
  // 沒實作、被拒或空的就是 `null`：整個功能不出現。送出時放進 `run.start` 的 `mention`，不轉成文字塞進 `input`。
  const agents = useAgentMention(client, threadId, conversation.connections);

  // **一顆中斷一個面板**（[#232](https://github.com/DemianLi/nexus-agent/issues/232)）。
  // 同一輪兩個工具都要核准時閘門逐次呼叫各自 `interrupt()`，折疊器逐 `interruptId`
  // 並存——每一顆各自帶著回答自己要用的那把鑰匙，所以每一個面板按下去落在自己那顆上。
  // 面板換掉輸入框、一次一個、先來先處理（#408，`PendingSwap`）。
  const pendings = conversation.state.pendings;
  // 還沒被領走的插話也算一格：它的鍵就是領走後那則人的話的 id，先記住，換成正式的時候才不會重播進場。
  const steers = pendingSteers(conversation.state);
  const isFresh = useFreshItems(
    [...conversation.state.entries.map((entry) => entry.id), ...steers.map((steer) => steer.key)],
    conversation.connected,
  );
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // 草稿空白時 Cmd/Ctrl+Enter 把排著的全部改成插話。一次只跑一趟：上一趟還在送時再按不重複送。
  const steeringAll = useRef(false);
  // 手機沒有實體鍵盤：手勢照樣生效，提示字在 640 以下不講快捷鍵（跟底列「⌘Enter 插話」同一條線，#710 第一步）。
  // **送出分兩道閘**。純文字跑著也送得出去：伺服器收下就排進送出佇列，開跑時才畫人的話。停在核准點時
  // 輸入框被面板換掉（Q3、§4.3），那道閘照樣擋。斜線命令（開頭那個字在命令清單上，#1929；技能的 `/名字` 是一句話）一輪沒收尾時照舊擋——伺服器那側也擋——只打 `/feedback`
  // 例外：它不起一輪，只開回饋對話框，而那個框送的 `feedback.record` 任何時候都收（#267 的 Q10）。命令在 `slash.list` 宣告過
  // 「忙的時候也放行」的那幾行（`/goal pause`）也過得去，判斷照伺服器的宣告，不在這裡另寫文法。
  const status = conversation.state.status;
  // `/model` 客戶端自己攔：它不起一輪、不進日誌，只改「下一步用哪顆」，所以跑著也能打，只要連著。
  const isModelLine = (line: string) =>
    modelSeat !== null &&
    parseModelLine(line, modelSeat.catalog, modelSeat.selection) !== undefined;
  // 功能開著且草稿裡有附件：沒打字也送得出去（文字或附件至少一個）。
  const hasDraftAttachments = serverSupportsAttachments() && draftAttachments.items.length > 0;
  const canSendLine = (line: string) =>
    isModelLine(line)
      ? conversation.connected
      : namesCommand(conversation.slashCommands, line)
        ? canRunSlash(
            conversation.connected,
            status,
            line,
            FEEDBACK_COMMAND_LINE,
            conversation.slashCommands,
          )
        : canSendText(conversation.connected, status, line, hasDraftAttachments);
  /**
   * 執行一行 `/model`。不是 `/model` 回 `undefined`（走一般流程）；打不開、找不到那顆回 `false`（那一行留在草稿，
   * 看得到為什麼）；其餘回 `true`。
   */
  const runModelLine = (line: string): boolean | undefined => {
    if (modelSeat === null) return undefined;
    const parsed = parseModelLine(line, modelSeat.catalog, modelSeat.selection);
    if (parsed === undefined) return undefined;
    if (parsed.kind === 'open') {
      setModelOpen(true);
      return true;
    }
    if (parsed.kind === 'unknown') {
      toast.error(MODEL_SELECT_FAILED, { description: `型錄上找不到「${parsed.query}」。` });
      return false;
    }
    void modelSeat.select(parsed.selection).then((failure) => {
      if (failure !== undefined) toast.error(MODEL_SELECT_FAILED, { description: failure });
    });
    return true;
  };
  // 封存的會話不給送：橫幅在輸入框上方，送出鈕停用。伺服器端也擋，這一道是第一道。
  const archived = isArchivedThread(threadManagement?.archivedIds, threadId);
  const draftNow = useRef('');
  const sending = useRef('');
  const submit = useSubmit({
    send: (...args) => {
      const text = args[0];
      sending.current = text;
      const sent = conversation.send(...args);
      void Promise.resolve(sent).finally(() => {
        if (sending.current === text) sending.current = '';
      });
      return sent;
    },
    allowed: canSendLine,
    enabled: !archived,
    mode: (gesture) => resolveSubmitMode(conversation.state.status, gesture),
    report: (outcome) => {
      if (!signedOutNow.current) reportToast(outcome);
    },
    intercept: runModelLine,
    commands: {
      adjudicate: conversation.adjudicate,
      names: (line) => namesCommand(conversation.slashCommands, line),
    },
    attachments: {
      items: () => (serverSupportsAttachments() ? draftAttachments.items : []),
      prepare: (items) => prepareAttachments(client, threadId, items, undefined, uploads.begin()),
      onRefused: uploads.settle,
      onAccepted: (ids) => {
        draftAttachments.removeMany(ids);
        uploads.forget(ids);
      },
    },
  });
  const { draft, canSend, locked: machineBusy } = submit;
  useEffect(() => {
    draftNow.current = draft;
  }, [draft]);
  useEffect(() => {
    liveDraft.current = () => (draftNow.current === '' ? sending.current : draftNow.current);
  }, [liveDraft]);
  const { setDraft } = submit;
  useEffect(() => {
    const arrival = peekArrival();
    if (arrival === undefined) return;
    if (arrival.restore?.threadId === threadId && arrival.restore.draft !== '') {
      setDraft(arrival.restore.draft);
    }
    composerRef.current?.focus();
    queueMicrotask(clearArrival);
  }, [threadId, setDraft]);
  const keyboardWide = useMinWidth(SM_BREAKPOINT);
  const steerQueueReady =
    canSteerQueue(
      conversation.connected,
      conversation.state.status,
      draft,
      steerableItems(conversation.state.inbox).length,
    ) &&
    !steeringAll.current &&
    // 等命令清單認、命令在途的期間不收（dsh `InputBar.tsx:156` 的 `canSteerQueue` 排除 `machineBusy`，#1929、#1941）。
    !machineBusy;
  const steerQueue = () => {
    if (steeringAll.current) return;
    steeringAll.current = true;
    void steerAll(steerableItems(conversation.state.inbox), conversation.updateQueue).then(
      (outcome) => {
        steeringAll.current = false;
        if (outcome.kind === 'stopped') toast(STEER_UNAVAILABLE_TEXT);
        else if (outcome.kind === 'failed') {
          toast.error(STEER_FAILED_TEXT, { description: outcome.message });
        }
      },
    );
  };
  const hasModelSeat = modelSeat !== null;
  const commands = useMemo(
    () =>
      hasModelSeat ? [...conversation.slashCommands, MODEL_SLASH] : conversation.slashCommands,
    [hasModelSeat, conversation.slashCommands],
  );
  // 佇列裡焦點要去的那一列不在了：輸入框看得到就交給它，被面板換掉時交給面板（同 `PendingSwap` 的落點）。
  const focusBelowQueue = useCallback(() => {
    const composer = composerRef.current;
    if (composer !== null && composer.closest('[inert]') === null) {
      composer.focus();
      return;
    }
    const panel = document.querySelector<HTMLElement>('[data-slot="pending-panel"]');
    (panel?.querySelector<HTMLElement>('[data-pending-focus]') ?? panel)?.focus();
  }, []);
  // 計劃分頁讀的是對話裡那一份：沒變就是同一個參照。
  const plans = usePlanLibrary(conversation.state.entries, pendings);
  // 成本分頁讀背景子代理自己的總帳：身分跟著 `[client, threadId]`，不然 `sources` 一變身分 memo 就擋不住。
  const subagentUsage = useMemo(
    () => createSubagentUsageLoader(client, threadId),
    [client, threadId],
  );
  // 觀測分頁按需拉軌跡的細節：快取跟著 `[client, threadId]`，分頁切走再回來不必重拉；換對話時中止進行中的請求。
  const trajectoryPull = useMemo(
    () => createTrajectoryPuller(client, threadId),
    [client, threadId],
  );
  useEffect(() => () => trajectoryPull.dispose(), [trajectoryPull]);
  const threadEvents = useMemo(
    () => createThreadEventsSource(client, threadId),
    [client, threadId],
  );
  // 右側欄讀的跟卡片同一批 store：分頁與卡片看到的是同一份快取。
  // `conversation` 放的是 store（身分穩定），不是對話狀態：後者每一格串流都變，`sources` 一變 `RightSidebarPanel` 的 `memo` 就擋不住。
  // 計劃分頁的旁路掃描從已載入那一頁的游標往前讀：第一頁到了才給，之前沒有游標可以起頭。
  const historyReady = conversation.history !== undefined;
  // 上一次的時間（清單那一列的 `updatedAt`，見 `ThreadSummary`）：第一次在清單上找到這一條時記下就不再讀，
  // 在這裡送出一句之後清單的時間就成了剛剛。找不到（清單沒載到、不列這一條）就只畫線。
  const listedRow =
    directory.listing.kind === 'ok'
      ? directory.listing.result.items.find((item) => item.threadId === threadId)
      : undefined;
  const listedAt = listedRow?.updatedAt;
  const sessionIdentity = useSessionIdentity(client, threadId, listedRow);
  const [lastActivity, setLastActivity] = useState(listedAt);
  if (lastActivity === undefined && listedAt !== undefined) setLastActivity(listedAt);
  // 伺服器不收這條下行時（thread 數滿了）不畫：跟狀態列的「打不開」矛盾。
  const replayEnd: ReplayEnd | undefined =
    conversation.refusal !== undefined
      ? undefined
      : conversation.history?.legacy === true
        ? { kind: 'legacy' }
        : origin === 'forked' && forkedFrom !== undefined
          ? {
              kind: 'forked',
              ...(forkedFrom.title === undefined ? {} : { sourceTitle: forkedFrom.title }),
              onOpenSource: () => onSwitch(forkedFrom.threadId),
            }
          : origin === 'recalled' || origin === 'listed'
            ? {
                kind: 'resumed',
                ...(lastActivity === undefined
                  ? {}
                  : { lastActivity: formatLastActivity(lastActivity) }),
              }
            : undefined;
  const sidebarSources = useMemo(
    () => ({
      changes,
      deliverableFiles,
      deliverableDownload,
      plans,
      conversation: conversation.store,
      subagentUsage,
      trajectoryPull,
      threadEvents,
      loadThrough: conversation.loadThrough,
      ...(historyReady ? { findPlan: conversation.findPlan } : {}),
    }),
    [
      changes,
      deliverableFiles,
      deliverableDownload,
      plans,
      conversation.store,
      subagentUsage,
      trajectoryPull,
      threadEvents,
      conversation.loadThrough,
      historyReady,
      conversation.findPlan,
    ],
  );

  return (
    <RightSidebarProvider threadId={threadId} sources={sidebarSources}>
      <AppSidebar
        directory={directory}
        currentThreadId={threadId}
        currentTitle={title}
        onNewConversation={() => onNewConversation(engaged)}
        onPick={onSwitch}
        search={searchThreads}
        {...(threadManagement === undefined ? {} : { management: threadManagement })}
      />
      {/* `SidebarInset` 就是 `<main>`。 */}
      {/* 基準寬 480：右側欄打開時會話區至少留這麼多，視窗再窄才輪到它讓（#640，見 `right-sidebar.tsx`）。 */}
      <SidebarInset
        id={CONVERSATION_ID}
        className="flex h-svh min-w-0 flex-col"
        style={{ flexBasis: 480 }}
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-2">
          <LeftSidebarTrigger />
          {/* 換字不做動效（Q4）；截斷時 `title` 帶全文。 */}
          <h1 className="min-w-0 flex-1 truncate text-body font-medium" title={heading}>
            {heading}
          </h1>
          {/* #574：這條對話累計燒了多少（root 日誌的總帳，不是畫面加總）。 */}
          <SessionUsage
            tokenUsage={tokenUsageOf(conversation.state.projections)}
            sessionStats={sessionStatsOf(conversation.state.projections)}
            identity={sessionIdentity.identity}
            onOpen={sessionIdentity.fill}
          />
          {topBarActions}
          {/* 會話標頭那一列的右端（#640 決定 2；#655 確認不用再搬）。 */}
          <RightSidebarToggle className="size-11 rounded-md lg:size-9" />
        </header>

        <ConversationBody
          conversation={conversation}
          {...(replayEnd === undefined ? {} : { replayEnd })}
          feedback={feedback}
          isFresh={isFresh}
          hasSteers={steers.length > 0}
          sessionLinks={sessionLinks}
          imageSource={imageSource}
          subagentControl={subagentControl}
          changes={changes}
          deliverableDownload={deliverableDownload}
          {...(onFork === undefined
            ? {}
            : {
                fork: {
                  forking,
                  onFork: (messageId: string) => onFork(messageId, conversation.state.title),
                },
              })}
        />

        <div className="mx-auto w-full max-w-2xl shrink-0 px-6 pt-2 pb-6">
          {/* 也在換手區外面，而且排最上面：計劃模式開著這件事，停在計劃審核點時更要看得到（#900）。 */}
          <PlanChip
            planMode={conversation.state.planMode}
            status={conversation.state.status}
            connected={conversation.connected}
            onExit={conversation.exitPlanMode}
          />
          {/* 目標列也在換手區外面（#945）：停在核准點時也看得到、暫停得了（#1517）；排在計劃標籤之後、待辦面板之前。 */}
          <GoalBar
            goal={conversation.state.goal}
            activation={conversation.state.goalActivation}
            connected={conversation.connected}
            onPause={conversation.pauseGoal}
          />
          {/* 換手區外面：底下換成核准或提問面板時照樣看得到，焦點搬移也不算它（#575 Q1）。 */}
          <TodoPanel todos={conversation.state.todos} status={conversation.state.status} />
          {/* 也在換手區外面：停在核准點時排著的照樣看得到、改得到（#645 Q3、Q7）。 */}
          <QueueDock
            items={conversation.state.inbox}
            status={conversation.state.status}
            connected={conversation.connected}
            onUpdate={conversation.updateQueue}
            onFocusFallback={focusBelowQueue}
          />
          {archived && threadManagement !== undefined && (
            <ArchivedBanner onRestore={() => threadManagement.onUnarchive(threadId)} />
          )}
          {/* 沒連上的 MCP 服務；已封存的不能再問，不畫。 */}
          {!archived && <McpWaitingLine projections={conversation.state.projections} />}
          {/* 狀態列貼著輸入框或面板的上緣（#3035），在換手區外面：「立刻重連」不算進焦點搬移的範圍。 */}
          <ConversationStatus conversation={conversation} />
          <PendingSwap
            pendings={pendings}
            askerOf={(pending) => pendingAsker(conversation.state, pending)?.label}
            composerRef={composerRef}
            renderPanel={(pending) => renderPendingPanel(conversation, pending)}
            renderActions={(pending) => renderPendingActions(conversation, pending)}
            composer={
              <Composer
                textareaRef={composerRef}
                draft={draft}
                onDraftChange={submit.setDraft}
                placeholder={inputPlaceholder({
                  connected: conversation.connected,
                  stall: connectionStall(conversation),
                  stoppedOnQuestion: stoppedOnQuestion(conversation.state),
                  steerQueue: steerQueueReady && keyboardWide,
                })}
                {...(steerQueueReady ? { onSteerQueue: steerQueue } : {})}
                canSend={canSend}
                {...(conversation.state.status === 'running'
                  ? { sendHint: runningSendHint(navigator.userAgent) }
                  : {})}
                onSubmit={submit.submit}
                commands={commands}
                skills={conversation.skills}
                fileReferences={fileReferences}
                sessionReferences={sessionReferences}
                // 底列照 SG demo：左邊是助理怎麼做事（模式＝權限），右邊是這則訊息用什麼送（模型、推理強度、
                // 用量環）。有待決時輸入框被面板換掉（藏起來、不卸載），三個都不畫，點開的清單與明細跟著關。
                {...(permissionSeat === null
                  ? {}
                  : {
                      footerStart: (
                        <PermissionSeat
                          seat={permissionSeat}
                          hidden={pendings.length > 0}
                          locked={permissionLocked(
                            conversation.connected,
                            status === 'running' || status === 'awaiting-input',
                          )}
                          // 成功的回話與失敗的原因由斜線命令那一套顯示（狀態列），這裡不另開一條。
                          // 座位送的一定是命令：直接走 `slash.run`，不經過送出認命令那一道。
                          onSwitch={(line) => void conversation.runCommand(line)}
                        />
                      ),
                    })}
                {...(agents !== null
                  ? {
                      agentMention: {
                        agents,
                        selected: submit.mentionedAgent,
                        onSelect: submit.selectAgent,
                      },
                    }
                  : {})}
                {...(serverSupportsAttachments()
                  ? {
                      attachments: {
                        items: draftAttachments.items,
                        onAdd: draftAttachments.add,
                        onRemove: draftAttachments.remove,
                        uploads: uploads.states,
                        onCancelUpload: uploads.cancel,
                      },
                    }
                  : {})}
                decorated={DECORATED_COMMANDS}
                // 從 `/` 選單直接執行不帶參數的命令：走斜線那一道閘（跑著時只有 `/feedback` 與命令宣告過的那幾行過得去，#1517）。
                // 認命令或有 input 的命令在途的期間不收（#1941；dsh 那段期間整個 editor 鎖著，選單沒有入口，`InputBar.tsx:147`、
                // `:154`）。選單直接執行的只有 bare 命令與被裝飾的命令（`applySlashPick`）：照 dsh 背景執行，不進在途
                // （`ui-commands/src/client/service.ts:271-275` 的 `runDetached`，#1971），沒收下由狀態列講（`runSlash`）。
                onRunCommand={submit.runCommand}
                // 一行在等命令清單認的期間整個鎖住：文字框唯讀、附件與 @ 標記改不了（dsh `InputBar.tsx:139-156`，#1929）。
                locked={machineBusy}
                // 附件上傳、等伺服器收下的期間，附件列上的移除不收：這一批在按送出當下就取好了，移掉的照樣會送出（#1941，dsh
                // `facade.ts:330-334`）。加入、貼上、拖放與取消上傳照舊：送出期間才加進來的留著（同一般句子在 dsh 的 detached）。
                removalLocked={submit.removalLocked}
                // **一輪在跑時才出現**。停在等人時輸入框被面板換掉了（§4.3）：核准面板沒有停止（#376 第 10、11 條），
                // 提問面板的停止是它自己的 ❌。伺服器只回受理，停下來的事實走下行，所以按下去不自己改狀態。任何分頁
                // 都按得動，不查是誰起的這一輪（#265 的 Q3）。
                stoppable={conversation.state.status === 'running'}
                stopDisabled={!conversation.connected}
                onStop={() => void conversation.cancel()}
                footerEnd={
                  <>
                    {modelSeat !== null && (
                      <ModelSeat
                        seat={modelSeat}
                        open={modelOpen}
                        onOpenChange={setModelOpen}
                        hidden={pendings.length > 0}
                      />
                    )}
                    <ContextMeter
                      pressure={conversation.state.contextPressure}
                      hidden={pendings.length > 0}
                    />
                  </>
                }
              />
            }
          />
        </div>
      </SidebarInset>
      <RightSidebarPanel />

      <ConversationFeedbackDialog feedback={feedback} />
    </RightSidebarProvider>
  );
}
