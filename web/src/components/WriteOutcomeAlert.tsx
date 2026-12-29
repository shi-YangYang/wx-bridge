import { ReloadOutlined } from '@ant-design/icons';
import { BeAlert, BeButton, BeFlex } from '@/components/beui';
import type { UnknownWriteNotice } from '@/lib/hooks/use-write-guard';

export function WriteOutcomeAlert({
  notice,
  onRefresh,
  onVerify,
}: {
  notice: UnknownWriteNotice;
  onRefresh: () => void;
  onVerify: () => void;
}) {
  const detail = notice.error.replace(/[。.!！?？]+$/, '');
  return (
    <BeAlert
      type="warning"
      showIcon
      message="操作结果未知"
      description={`${detail}。请先刷新并核对远端状态，确认是否已生效后再继续。`}
      action={(
        <BeFlex gap={6} wrap="wrap" align="center">
          <BeButton
            size="small"
            icon={<ReloadOutlined />}
            loading={notice.refreshing}
            onClick={onRefresh}
          >
            刷新并核对
          </BeButton>
          {notice.refreshed ? (
            <BeButton size="small" type="primary" onClick={onVerify}>
              已核对，重新操作
            </BeButton>
          ) : null}
        </BeFlex>
      )}
      style={{ marginBottom: 12 }}
    />
  );
}

export function WriteOutcomeAlerts({
  notices,
  onRefresh,
  onVerify,
  className,
}: {
  notices: UnknownWriteNotice[];
  onRefresh: (scope: string) => void;
  onVerify: (scope: string) => void;
  className?: string;
}) {
  if (notices.length === 0) return null;
  return (
    <div className={className}>
      {notices.map((notice) => (
        <WriteOutcomeAlert
          key={notice.scope}
          notice={notice}
          onRefresh={() => onRefresh(notice.scope)}
          onVerify={() => onVerify(notice.scope)}
        />
      ))}
    </div>
  );
}
