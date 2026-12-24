import type { ThemeConfig } from 'antd';

/** Ant Design 6 主题：与 styles/index.css 的 CSS 变量保持同一套松绿 / 米白配色。 */
export const antdTheme: ThemeConfig = {
  cssVar: { key: 'wxbridge' },
  token: {
    colorPrimary: '#0c6f52',
    colorInfo: '#0c6f52',
    colorSuccess: '#0c8a57',
    colorWarning: '#c9830a',
    colorError: '#c94141',
    colorText: '#10231d',
    colorTextSecondary: '#50655e',
    colorTextTertiary: '#84958f',
    colorTextQuaternary: '#a4b3ae',
    colorBorder: '#d9e3dc',
    colorBorderSecondary: '#e7eeea',
    colorBgLayout: '#f1f4ef',
    colorBgContainer: '#ffffff',
    colorFillAlter: '#f5f8f6',
    colorFillSecondary: '#eef4f0',
    colorFillTertiary: '#f4f7f5',
    borderRadius: 10,
    borderRadiusLG: 14,
    borderRadiusSM: 7,
    controlHeight: 36,
    fontSize: 14,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    boxShadowSecondary:
      '0 1px 2px rgba(16, 35, 29, 0.04), 0 14px 34px -18px rgba(16, 35, 29, 0.28)',
    wireframe: false,
  },
  components: {
    Button: {
      fontWeight: 550,
      primaryShadow: '0 8px 18px -10px rgba(12, 111, 82, 0.65)',
      defaultShadow: 'none',
      dangerShadow: 'none',
      controlHeight: 36,
    },
    Card: {
      paddingLG: 20,
      headerFontSize: 15,
    },
    Table: {
      headerBg: '#f6f9f7',
      headerColor: '#50655e',
      headerSplitColor: 'transparent',
      headerBorderRadius: 10,
      rowHoverBg: '#f4faf7',
      cellPaddingBlock: 11,
      cellPaddingInline: 12,
      borderColor: '#edf2ee',
    },
    Modal: {
      titleFontSize: 16.5,
      borderRadiusLG: 16,
    },
    Drawer: {
      paddingLG: 22,
    },
    Input: {
      activeShadow: '0 0 0 3px rgba(12, 111, 82, 0.12)',
      hoverBorderColor: '#8fc4ad',
      activeBorderColor: '#0c6f52',
      paddingInline: 11,
    },
    InputNumber: {
      activeShadow: '0 0 0 3px rgba(12, 111, 82, 0.12)',
      hoverBorderColor: '#8fc4ad',
      activeBorderColor: '#0c6f52',
    },
    Select: {
      activeOutlineColor: 'rgba(12, 111, 82, 0.12)',
      hoverBorderColor: '#8fc4ad',
      optionSelectedBg: '#e4f7ee',
    },
    Segmented: {
      trackBg: '#eaf0ec',
      itemSelectedBg: '#ffffff',
      itemColor: '#50655e',
      itemSelectedColor: '#10231d',
      trackPadding: 3,
    },
    Tabs: {
      inkBarColor: '#0c6f52',
      itemSelectedColor: '#0c6f52',
      itemHoverColor: '#0c6f52',
    },
    Tag: {
      borderRadiusSM: 6,
      defaultBg: '#f3f7f4',
      defaultColor: '#50655e',
    },
  },
};
