import { forwardRef, type ComponentProps, type ComponentType, type HTMLAttributes, type ReactNode } from 'react';
import {
  Alert,
  AutoComplete,
  Badge,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Flex,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { AutoCompleteProps, ButtonProps, InputProps, InputRef, SelectProps } from 'antd';
import { motion } from 'motion/react';
import { EASE_OUT } from '@/lib/ease';
import { cn } from '@/lib/utils';

/**
 * beUI 二开组件层：基于 beUI 的 motion 交互语言 + Ant Design 内核进行二次封装。
 * 页面只组合这些语义组件，不直接写原生按钮、输入框、下拉框等 HTML 控件。
 */
const MotionButton = motion.create(Button) as unknown as ComponentType<ButtonProps & Record<string, unknown>>;

export function BeButton({ disabled, loading, whileTap, whileHover, transition, className, ...props }: ButtonProps & { whileTap?: Record<string, unknown>; whileHover?: Record<string, unknown>; transition?: Record<string, unknown> }) {
  return (
    <MotionButton
      {...props}
      disabled={disabled}
      loading={loading}
      className={cn('wb-be-button', className)}
      whileHover={!disabled && !loading ? (whileHover ?? { y: -1 }) : undefined}
      whileTap={!disabled && !loading ? (whileTap ?? { scale: 0.97 }) : undefined}
      transition={transition ?? { duration: 0.16, ease: EASE_OUT }}
    />
  );
}

export function BeIconButton({ className, ...props }: ButtonProps) {
  return <BeButton type={props.type ?? 'text'} {...props} className={cn('wb-be-icon-button', className)} />;
}

export const BeInput = forwardRef<InputRef, InputProps>(({ className, ...props }, ref) => (
  <Input ref={ref} {...props} className={cn('wb-be-input', className)} />
));
BeInput.displayName = 'BeInput';

export function BePasswordInput({ className, ...props }: InputProps) {
  return <Input.Password {...props} className={cn('wb-be-input', className)} />;
}

export function BeTextArea({ className, ...props }: ComponentProps<typeof Input.TextArea>) {
  return <Input.TextArea {...props} className={cn('wb-be-textarea', className)} />;
}

export function BeInputNumber({ className, ...props }: ComponentProps<typeof InputNumber>) {
  return <InputNumber {...props} className={cn('wb-be-input-number', className)} />;
}

export function BeSelect<T = string>({ className, ...props }: SelectProps<T>) {
  return <Select<T> {...props} className={cn('wb-be-select', className)} />;
}
export function BeAutoComplete({ className, ...props }: AutoCompleteProps) {
  return <AutoComplete {...props} className={cn('wb-be-autocomplete', className)} />;
}


export function BeSwitch({ className, ...props }: ComponentProps<typeof Switch>) {
  return <Switch {...props} className={cn('wb-be-switch', className)} />;
}

export function BeCheckbox({ className, ...props }: ComponentProps<typeof Checkbox>) {
  return <Checkbox {...props} className={cn('wb-be-checkbox', className)} />;
}

export function BeSegmented<T extends string | number>({ className, ...props }: ComponentProps<typeof Segmented<T>>) {
  return <Segmented<T> {...props} className={cn('wb-be-segmented', className)} />;
}

export function BeTag({ className, ...props }: ComponentProps<typeof Tag>) {
  return <Tag {...props} className={cn('wb-be-tag', className)} />;
}
export function BeBadge({ className, ...props }: ComponentProps<typeof Badge>) {
  return <Badge {...props} className={cn('wb-be-badge', className)} />;
}

export function BeAlert({ className, ...props }: ComponentProps<typeof Alert>) {
  return <Alert {...props} className={cn('wb-be-alert', className)} />;
}


export function BeTooltip({ className, ...props }: ComponentProps<typeof Tooltip>) {
  return <Tooltip {...props} overlayClassName={cn('wb-be-tooltip', className)} />;
}

export function BeModal({ className, ...props }: ComponentProps<typeof Modal>) {
  return <Modal {...props} className={cn('wb-be-modal', className)} />;
}

export function BeDrawer({ className, ...props }: ComponentProps<typeof Drawer>) {
  return <Drawer {...props} className={cn('wb-be-drawer', className)} />;
}

export function BePopconfirm({ className, ...props }: ComponentProps<typeof Popconfirm>) {
  return <Popconfirm {...props} overlayClassName={cn('wb-be-popconfirm', className)} />;
}

export function BeSpin({ className, ...props }: ComponentProps<typeof Spin>) {
  return <Spin {...props} className={cn('wb-be-spin', className)} />;
}

export function BeEmpty({ className, ...props }: ComponentProps<typeof Empty>) {
  return <Empty {...props} className={cn('wb-be-empty', className)} />;
}

export function BeFlex({ className, ...props }: ComponentProps<typeof Flex>) {
  return <Flex {...props} className={cn('wb-be-flex', className)} />;
}

export function BeSpace({ className, ...props }: ComponentProps<typeof Space>) {
  return <Space {...props} className={cn('wb-be-space', className)} />;
}

export function BePanel({ className, children, ...props }: HTMLAttributes<HTMLElement> & { children?: ReactNode }) {
  return <section {...props} className={cn('wb-be-panel', className)}>{children}</section>;
}

export function BeStack({ className, children, ...props }: ComponentProps<typeof Flex>) {
  return <Flex vertical {...props} className={cn('wb-be-stack', className)}>{children}</Flex>;
}

export function BeRow({ className, children, ...props }: ComponentProps<typeof Flex>) {
  return <Flex {...props} className={cn('wb-be-row', className)}>{children}</Flex>;
}

type BeTextProps = Omit<ComponentProps<typeof Typography.Text>, 'type'> & {
  as?: 'p' | 'span' | 'strong' | 'small' | 'label';
  type?: ComponentProps<typeof Typography.Text>['type'];
};

export function BeText({ className, children, as = 'span', type, ...props }: BeTextProps) {
  if (as === 'p') {
    return <Typography.Paragraph {...props} type={type} className={cn('wb-be-text', className)}>{children}</Typography.Paragraph>;
  }
  return <Typography.Text {...props} type={type} strong={props.strong || as === 'strong' || as === 'label'} className={cn('wb-be-text', className)}>{children}</Typography.Text>;
}

export function BeTitle({ className, children, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h2 {...props} className={cn('wb-be-title', className)}>{children}</h2>;
}

export function BeLink({ className, children, ...props }: ComponentProps<typeof Typography.Link>) {
  return <Typography.Link {...props} className={cn('wb-be-link', className)}>{children}</Typography.Link>;
}

export function BeDivider({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div role="separator" {...props} className={cn('wb-be-divider', className)} />;
}

export function BeRangeInput(props: ComponentProps<'input'>) {
  return <input {...props} className={cn('wb-be-range-input', props.className)} />;
}

export const BeFileInput = forwardRef<HTMLInputElement, ComponentProps<'input'>>(({ className, ...props }, ref) => (
  <input ref={ref} type="file" {...props} className={cn('wb-be-file-input', className)} />
));
BeFileInput.displayName = 'BeFileInput';
