import type { ThemeConfig } from 'antd';

/** Ant Design 6 主题：与 styles/index.css 共用“深墨靛蓝 + 冷白画布”语义色与动效节奏。 */
export const antdTheme: ThemeConfig = {
  cssVar: { key: 'wxbridge' },
  token: {
    colorPrimary: '#4f46e5',
    colorInfo: '#4f46e5',
    colorSuccess: '#16a34a',
    colorWarning: '#d97706',
    colorError: '#dc2626',
    colorText: '#111827',
    colorTextSecondary: '#475467',
    colorTextTertiary: '#98a2b3',
    colorTextQuaternary: '#cbd5e1',
    colorBorder: '#dfe3ee',
    colorBorderSecondary: '#edf0f6',
    colorBgLayout: '#f4f5fb',
    colorBgContainer: '#ffffff',
    colorFillAlter: '#f7f8fc',
    colorFillSecondary: '#eef0f7',
    colorFillTertiary: '#f4f5fa',
    borderRadius: 10,
    borderRadiusLG: 14,
    borderRadiusSM: 7,
    controlHeight: 36,
    fontSize: 14,
    motionDurationFast: '0.12s',
    motionDurationMid: '0.22s',
    motionDurationSlow: '0.3s',
    motionEaseInOut: 'cubic-bezier(0.22, 1, 0.36, 1)',
    motionEaseOut: 'cubic-bezier(0.22, 1, 0.36, 1)',
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    boxShadowSecondary:
      '0 2px 6px rgba(15, 23, 42, 0.04), 0 16px 36px -18px rgba(15, 23, 42, 0.18)',
    wireframe: false,
  },
  components: {
    Button: {
      fontWeight: 550,
      primaryShadow: '0 6px 16px -8px rgba(79, 70, 229, 0.55)',
      defaultShadow: 'none',
      dangerShadow: '0 6px 16px -8px rgba(220, 38, 38, 0.38)',
      controlHeight: 36,
    },
    Card: {
      paddingLG: 20,
      headerFontSize: 15,
    },
    Table: {
      headerBg: '#f7f8fc',
      headerColor: '#475467',
      headerSplitColor: 'transparent',
      headerBorderRadius: 10,
      rowHoverBg: '#f5f6ff',
      cellPaddingBlock: 11,
      cellPaddingInline: 12,
      borderColor: '#edf0f6',
    },
    Modal: {
      titleFontSize: 16.5,
      borderRadiusLG: 16,
    },
    Drawer: {
      paddingLG: 22,
    },
    Input: {
      activeShadow: '0 0 0 3px rgba(79, 70, 229, 0.14)',
      hoverBorderColor: '#a5b4fc',
      activeBorderColor: '#4f46e5',
      paddingInline: 11,
    },
    InputNumber: {
      activeShadow: '0 0 0 3px rgba(79, 70, 229, 0.14)',
      hoverBorderColor: '#a5b4fc',
      activeBorderColor: '#4f46e5',
    },
    Select: {
      activeOutlineColor: 'rgba(79, 70, 229, 0.14)',
      hoverBorderColor: '#a5b4fc',
      optionSelectedBg: '#eef2ff',
    },
    Segmented: {
      trackBg: '#eef0f7',
      itemSelectedBg: '#ffffff',
      itemColor: '#475467',
      itemSelectedColor: '#312e81',
      trackPadding: 3,
    },
    Tabs: {
      inkBarColor: '#4f46e5',
      itemSelectedColor: '#4f46e5',
      itemHoverColor: '#4338ca',
    },
    Tag: {
      borderRadiusSM: 6,
      defaultBg: '#f3f4f8',
      defaultColor: '#475467',
    },
  },
};
