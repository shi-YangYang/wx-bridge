import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from 'antd';
import { InboxOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { AnimatedNumber } from '@/components/motion/animated-number';
import { errorMessage } from '@/lib/api';
import { avatarColor, formatCountdown, formatPercent, formatShort, initialOf, RISK_TYPE_LABEL, STATUS_META } from '@/lib/format';
import type { AccountStatus, RiskEvent, SeriesPoint } from '@/lib/types';

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="wb-page-header">
      <div>
        <h1 className="wb-page-title">{title}</h1>
      </div>
      {actions ? <div className="wb-page-actions">{actions}</div> : null}
    </div>
  );
}

export function InitialAvatar({ name, seed, size = 36 }: { name: string; seed?: string; size?: number }) {
  const bg = avatarColor(seed || name);
  return (
    <span
      aria-hidden
      style={{
        width: size,
        height: size,
        flex: `0 0 ${size}px`,
        borderRadius: size >= 44 ? 14 : 10,
        background: `linear-gradient(145deg, ${bg}, ${bg}cc)`,
        color: '#fff',
        display: 'grid',
        placeItems: 'center',
        fontWeight: 600,
        fontSize: Math.round(size * 0.4),
        lineHeight: 1,
      }}
    >
      {initialOf(name)}
    </span>
  );
}

const failedAvatarUrls = new Set<string>();

/** 真实头像（sidecar 可用时）；加载失败或 mock 账号自动回退为首字母头像。 */
export function EntityAvatar({
  name,
  seed,
  size = 36,
  accountId,
  kind = 'contact',
  target,
}: {
  name: string;
  seed?: string;
  size?: number;
  accountId?: string | null;
  kind?: 'self' | 'contact' | 'group';
  target?: string | null;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [accountId, kind, target]);
  const canFetch = Boolean(accountId && (kind === 'self' || (target && target !== 'filehelper')));
  const query = new URLSearchParams({ accountId: accountId ?? '', kind });
  if (kind !== 'self' && target) query.set('target', target);
  const src = `/api/avatars?${query.toString()}`;
  const radius = size >= 44 ? 14 : 10;
  if (!canFetch || failed || failedAvatarUrls.has(src)) return <InitialAvatar name={name} seed={seed || target || name} size={size} />;
  return (
    <span className="wb-avatar" style={{ width: size, height: size, flex: `0 0 ${size}px`, borderRadius: radius }}>
      <InitialAvatar name={name} seed={seed || target || name} size={size} />
      <img
        className="wb-avatar-img wb-avatar-overlay"
        src={src}
        width={size}
        height={size}
        alt=""
        loading="lazy"
        draggable={false}
        style={{ borderRadius: radius }}
        onError={() => {
          failedAvatarUrls.add(src);
          setFailed(true);
        }}
      />
    </span>
  );
}

export function StatusBadge({ status, size = 'sm' }: { status: AccountStatus; size?: 'sm' | 'md' }) {
  const meta = STATUS_META[status];
  return (
    <AnimatedBadge status={meta.badge} size={size} pulse={status === 'risk_paused'}>
      {meta.label}
    </AnimatedBadge>
  );
}

export function Meter({ label, used, cap }: { label: string; used: number; cap: number }) {
  const percent = formatPercent(used, cap);
  const tone = used >= cap ? 'danger' : percent >= 80 ? 'warn' : '';
  return (
    <div className="wb-meter-row">
      <div className="wb-meter-top">
        <span className="wb-meter-name">{label}</span>
        <span className="wb-meter-num">
          {used} <span>/ {cap}</span>
        </span>
      </div>
      <div className="wb-meter-track" role="progressbar" aria-label={label} aria-valuenow={used} aria-valuemax={cap}>
        <div className={`wb-meter-fill ${tone}`} style={{ width: `${Math.max(percent, used > 0 ? 3 : 0)}%` }} />
      </div>
    </div>
  );
}

export function AnimatedCount({ value, suffix }: { value: number; suffix?: string }) {
  return (
    <span className="wb-stat-value">
      <AnimatedNumber value={value} duration={0.9} />
      {suffix ? <small>{suffix}</small> : null}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="wb-empty">
      <div className="wb-empty-icon">{icon ?? <InboxOutlined />}</div>
      <div className="wb-empty-title">{title}</div>
      {description ? <div className="wb-empty-desc">{description}</div> : null}
      {action}
    </div>
  );
}

export function NoAccountState({ description }: { description?: string }) {
  return (
    <div className="wb-card">
      <EmptyState
        icon={<RobotOutlined />}
        title="还没有接入微信账号"
        description={description ?? '接入一个微信账号后，消息、自动回复、发送队列与风控数据会显示在这里。'}
        action={
          <Link to="/accounts">
            <Button type="primary">添加账号</Button>
          </Link>
        }
      />
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="wb-card">
      <EmptyState
        icon={<ReloadOutlined />}
        title="数据加载失败"
        description={errorMessage(error)}
        action={
          onRetry ? (
            <Button onClick={onRetry} icon={<ReloadOutlined />}>
              重试
            </Button>
          ) : null
        }
      />
    </div>
  );
}

export function LoadingBlock({ rows = 5 }: { rows?: number }) {
  return (
    <div className="wb-card wb-card-pad">
      <div className="wb-skeleton" aria-label="加载中">
        {Array.from({ length: rows }).map((_, index) => (
          <div
            key={index}
            className="wb-skeleton-line"
            style={{ width: `${[92, 78, 86, 64, 72, 58][index % 6]}%`, height: index === 0 ? 18 : 12 }}
          />
        ))}
      </div>
    </div>
  );
}

export function ActivityChart({ series }: { series: SeriesPoint[] }) {
  const peak = series.reduce((max, point) => Math.max(max, point.inbound + point.outbound), 0);
  const max = Math.max(1, peak);
  const yTicks = [max, Math.ceil(max / 2), 0];
  const hasData = peak > 0;
  return (
    <div>
      <div className="wb-chart" role="img" aria-label="过去 24 小时收发消息数量">
        <div className="wb-chart-y">
          {yTicks.map((tick, index) => (
            <span key={index}>{tick}</span>
          ))}
        </div>
        <div className="wb-chart-plot">
          {series.map((point, index) => {
            const total = point.inbound + point.outbound;
            const outH = (point.outbound / max) * 100;
            const inH = (point.inbound / max) * 100;
            const showLabel = index === 0 || index === 6 || index === 12 || index === 18;
            return (
              <div
                key={point.bucket}
                className="wb-chart-col"
                title={`${formatShort(point.start)} 前后：收到 ${point.inbound} 条，发出 ${point.outbound} 条`}
              >
                <div className="wb-chart-stack" style={{ height: '100%', justifyContent: 'flex-end' }}>
                  {total > 0 ? (
                    <>
                      {point.outbound > 0 ? <div className="wb-chart-bar wb-chart-out" style={{ height: `${Math.max(outH, 3)}%` }} /> : null}
                      {point.inbound > 0 ? <div className="wb-chart-bar wb-chart-in" style={{ height: `${Math.max(inH, 3)}%` }} /> : null}
                    </>
                  ) : null}
                </div>
                {showLabel ? (
                  <span className="wb-chart-x" style={{ left: index === 0 ? 0 : '50%', transform: index === 0 ? 'none' : 'translateX(-50%)' }}>
                    {(() => {
                      const d = new Date(point.start);
                      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
                    })()}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      {!hasData ? <div className="wb-muted" style={{ fontSize: 13.5, textAlign: 'center', marginTop: 2 }}>过去 24 小时暂无消息</div> : null}
    </div>
  );
}

export function ActivityLegend() {
  return (
    <div className="wb-legend">
      <span>
        <i style={{ background: '#0c8a57' }} />
        发出
      </span>
      <span>
        <i style={{ background: '#b8e3d0' }} />
        收到
      </span>
    </div>
  );
}

export function RiskEventList({ events, emptyText = '暂无风控事件' }: { events: RiskEvent[]; emptyText?: string }) {
  if (events.length === 0) {
    return <div className="wb-muted" style={{ fontSize: 13.5, padding: '14px 0 6px' }}>{emptyText}</div>;
  }
  return (
    <div>
      {events.map((event) => {
        const title = RISK_TYPE_LABEL[event.type] ?? event.type;
        const meta: string[] = [formatShort(event.createdAt)];
        if (typeof event.meta.strikes === 'number') meta.push(`连续第 ${event.meta.strikes} 次`);
        if (typeof event.meta.durationMs === 'number') meta.push(`暂停 ${formatCountdown(event.meta.durationMs)}`);
        return (
          <div className="wb-event" key={event.id}>
            <span className={`wb-event-dot ${event.level}`} />
            <div className="wb-event-body">
              <div className="wb-event-title">
                {title}
                {event.message ? <span style={{ fontWeight: 400, color: '#50655e' }}> · {event.message}</span> : null}
              </div>
              <div className="wb-event-meta">{meta.join(' · ')}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
