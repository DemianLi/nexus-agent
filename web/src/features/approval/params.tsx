import { cn } from '@/lib/utils';

/** 一段參數。核准卡與結果不明的卡共用；只給這個資料夾用。 */
export function Params({ args, className }: { args: unknown; className?: string }) {
  return (
    <pre className={cn('text-muted-foreground font-mono text-tip whitespace-pre-wrap', className)}>
      {/* 參數解不開的那顆，酬載帶的是模型吐的原字串（#281）：原樣顯示，不再包一層引號。 */}
      {typeof args === 'string' ? args : JSON.stringify(args, null, 2)}
    </pre>
  );
}
