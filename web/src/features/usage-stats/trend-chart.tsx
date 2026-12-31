import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';

import { Button } from '@/components/ui/button';
import { openLabel, STATS_COPY } from '@/features/usage-stats/copy';
import { AXIS_STEPS, axisStep, bucketName, tickName } from '@/features/usage-stats/trend';
import type { Bucket, Grain } from '@/features/usage-stats/trend';

/** 還量不到寬度時照這麼寬畫。 */
const FALLBACK_WIDTH = 640;
/** 12px 的數字一個最寬多少。 */
const DIGIT = 7.5;
/** 觸控與滑鼠點得到的最窄一格（WCAG 2.5.8）。 */
const MIN_TARGET = 24;
const MAX_BAR = 40;
const HEIGHT = 260;
/** 0 與軸頂的位置。軸頂上面放軸名與最高那一點的數字，0 下面放提問次數與日期。 */
const FLOOR = 212;
const CEILING = 40;

const textWidth = (value: number | string): number => String(value).length * DIGIT;
const spoken = (bucket: Bucket): string =>
  `${bucketName(bucket)}：${String(bucket.turns)} 次、${String(bucket.users)} 人`;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    // 分頁藏起來時寬度是 0，留著原本的。
    const measure = (): void => setWidth((was) => node.clientWidth || was);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * 提問次數（長條，左軸）與使用人數（折線，右軸），兩軸都從 0 起、共用格線。
 *
 * 每一格都放得下數字時全部寫出來，一格就是一顆鈕，按了看那幾題。放不下時整張圖是一根滑桿，數字寫在圖下面：指到只預覽那一格的數字；
 * 按一下或用鍵盤移到才算選到，旁邊才有看那幾題的鈕。滑鼠從圖上移到鈕的路上會經過別格，所以指到不能算選到。
 */
export function TrendChart({
  buckets,
  grain,
  onOpen,
}: {
  readonly buckets: readonly Bucket[];
  readonly grain: Grain;
  readonly onOpen: (bucket: Bucket) => void;
}) {
  const [ref, width] = useWidth();
  const [picked, setPicked] = useState<number>();
  const [hovered, setHovered] = useState<number>();
  const mostTurns = Math.max(...buckets.map((each) => each.turns));
  const mostUsers = Math.max(...buckets.map((each) => each.users));
  const turnsStep = axisStep(mostTurns);
  const usersStep = axisStep(mostUsers);
  const left = Math.max(textWidth(turnsStep * AXIS_STEPS), 24) + 8;
  const right = Math.max(textWidth(usersStep * AXIS_STEPS), 24) + 8;
  const plot = width - left - right;
  const slot = plot / buckets.length;
  const fits = slot >= Math.max(MIN_TARGET, textWidth(Math.max(mostTurns, mostUsers)) + 4);
  const middle = (index: number): number => left + slot * (index + 0.5);
  const heightOf = (value: number, step: number): number =>
    (value / (step * AXIS_STEPS)) * (FLOOR - CEILING);
  const bar = Math.min(slot * 0.6, MAX_BAR);
  const line = buckets
    .map(({ users }, index) => `${middle(index)},${FLOOR - heightOf(users, usersStep)}`)
    .join(' ');
  const widestTick = Math.max(...buckets.map((each) => textWidth(tickName(each, grain))));
  const every = Math.ceil((widestTick + 8) / slot);
  const shown = fits ? undefined : (hovered ?? picked);
  const last = buckets.length - 1;

  const indexAt = (event: PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>): number => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = Math.floor(((event.clientX - box.left) / box.width) * buckets.length);
    return Math.min(last, Math.max(0, at));
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const now = picked ?? last;
    const next = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setHovered(undefined);
    setPicked(Math.min(last, Math.max(0, next)));
  };

  return (
    <div className="flex flex-col gap-2">
      <Legend />
      <div ref={ref} className="relative" style={{ height: HEIGHT }}>
        {fits ? (
          <ul role="list" aria-label={STATS_COPY.trend}>
            {buckets.map((bucket, index) => (
              <li key={bucket.from}>
                <Button
                  type="button"
                  variant="ghost"
                  className="absolute inset-y-0 h-full px-0"
                  style={{ left: left + slot * index, width: slot }}
                  aria-label={`${spoken(bucket)}，到對話檢索查看`}
                  onClick={() => onOpen(bucket)}
                />
              </li>
            ))}
          </ul>
        ) : (
          <div
            role="slider"
            tabIndex={0}
            aria-label={STATS_COPY.trend}
            aria-valuemin={0}
            aria-valuemax={last}
            aria-valuenow={picked ?? last}
            aria-valuetext={spoken(buckets[picked ?? last]!)}
            className="absolute inset-y-0 touch-pan-y"
            style={{ left, width: plot }}
            onFocus={() => setPicked((was) => was ?? last)}
            onKeyDown={onKeyDown}
            onPointerMove={(event) => setHovered(indexAt(event))}
            onPointerLeave={() => setHovered(undefined)}
            onClick={(event) => setPicked(indexAt(event))}
          />
        )}
        <svg
          aria-hidden
          width={width}
          height={HEIGHT}
          className="pointer-events-none absolute inset-0 fill-muted-foreground text-tip tabular-nums"
        >
          <text x={left - 8} y={14} textAnchor="end">
            {STATS_COPY.turnsAxis}
          </text>
          <text x={width - right + 8} y={14}>
            {STATS_COPY.usersAxis}
          </text>
          {Array.from({ length: AXIS_STEPS + 1 }, (_, index) => {
            const y = FLOOR - ((FLOOR - CEILING) / AXIS_STEPS) * index;
            return (
              <g key={index}>
                <line x1={left} x2={width - right} y1={y} y2={y} className="stroke-border" />
                <text x={left - 8} y={y + 4} textAnchor="end">
                  {turnsStep * index}
                </text>
                <text x={width - right + 8} y={y + 4}>
                  {usersStep * index}
                </text>
              </g>
            );
          })}
          {shown !== undefined && (
            <line
              data-cursor
              x1={middle(shown)}
              x2={middle(shown)}
              y1={CEILING}
              y2={FLOOR}
              className="stroke-foreground"
            />
          )}
          {buckets.map(({ from, turns }, index) => (
            <rect
              key={from}
              data-series="turns"
              x={middle(index) - bar / 2}
              y={FLOOR - heightOf(turns, turnsStep)}
              width={bar}
              height={heightOf(turns, turnsStep)}
              className="fill-chart-2 dark:fill-chart-4"
            />
          ))}
          {/* 底下先墊一條底色，折線疊在長條上才分得開；長條很細時會被它蓋掉，就不墊。 */}
          {fits && (
            <polyline
              data-halo
              points={line}
              fill="none"
              strokeWidth={6}
              className="stroke-background"
            />
          )}
          <polyline
            points={line}
            fill="none"
            strokeWidth={2}
            className="stroke-chart-5 dark:stroke-chart-1"
          />
          {buckets.map(({ from, turns, users }, index) => {
            const y = FLOOR - heightOf(users, usersStep);
            const dot = fits || index === shown || buckets.length === 1;
            return (
              <g key={from} textAnchor="middle">
                {dot && (
                  <circle
                    data-series="users"
                    cx={middle(index)}
                    cy={y}
                    r={4}
                    strokeWidth={2}
                    className="fill-chart-5 stroke-background dark:fill-chart-1"
                  />
                )}
                {fits && (
                  <>
                    <text
                      data-value="users"
                      x={middle(index)}
                      y={y - 9}
                      strokeWidth={4}
                      className="fill-foreground stroke-background [paint-order:stroke]"
                    >
                      {users}
                    </text>
                    <text
                      data-value="turns"
                      x={middle(index)}
                      y={FLOOR + 16}
                      className="fill-foreground"
                    >
                      {turns}
                    </text>
                  </>
                )}
                {index % every === 0 && (
                  <text data-tick x={middle(index)} y={HEIGHT - 12}>
                    {tickName(buckets[index]!, grain)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {!fits && (
        <div className="flex min-h-11 flex-wrap items-center gap-x-3 text-ui lg:min-h-9">
          {shown !== undefined && <p className="tabular-nums">{spoken(buckets[shown]!)}</p>}
          {shown === undefined || shown !== picked ? (
            <p className="text-tip text-muted-foreground">{STATS_COPY.pick}</p>
          ) : (
            <Button
              type="button"
              variant="outline"
              className="h-11 lg:h-9"
              aria-label={openLabel(bucketName(buckets[shown]!), buckets[shown]!.turns)}
              onClick={() => onOpen(buckets[shown]!)}
            >
              {STATS_COPY.view}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-tip text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <svg aria-hidden width={12} height={12} className="fill-chart-2 dark:fill-chart-4">
          <rect width={12} height={12} />
        </svg>
        {STATS_COPY.turnsLegend}
      </span>
      <span className="flex items-center gap-1.5">
        <svg
          aria-hidden
          width={20}
          height={12}
          className="fill-chart-5 stroke-chart-5 dark:fill-chart-1 dark:stroke-chart-1"
        >
          <line x1={0} x2={20} y1={6} y2={6} strokeWidth={2} />
          <circle cx={10} cy={6} r={3} />
        </svg>
        {STATS_COPY.usersLegend}
      </span>
    </div>
  );
}
