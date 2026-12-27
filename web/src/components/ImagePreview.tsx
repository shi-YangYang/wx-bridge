import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ImageViewer,
  ImageViewerCaption,
  ImageViewerClose,
  ImageViewerContent,
  type LightboxImage,
} from '@/components/motion/morphing-lightbox';

interface OpenImageOptions {
  width?: number;
  height?: number;
  caption?: string;
}

interface ImagePreviewContextValue {
  openImage: (src: string, alt: string, options?: OpenImageOptions) => void;
}

const ImagePreviewContext = createContext<ImagePreviewContextValue>({
  openImage: () => undefined,
});

export function useImagePreview(): ImagePreviewContextValue {
  return useContext(ImagePreviewContext);
}

/** 全局图片遮罩预览，使用 beUI 的 ImageViewer（morphing-lightbox）源码。 */
export function ImagePreviewProvider({ children }: { children: ReactNode }) {
  const [image, setImage] = useState<LightboxImage | null>(null);
  const [open, setOpen] = useState(false);
  const sequence = useRef(0);

  const openImage = useCallback((src: string, alt: string, options: OpenImageOptions = {}) => {
    const width = Number.isFinite(options.width) && (options.width ?? 0) > 0 ? Math.round(options.width!) : 1200;
    const height = Number.isFinite(options.height) && (options.height ?? 0) > 0 ? Math.round(options.height!) : 900;
    sequence.current += 1;
    const label = alt.trim() || '图片消息';
    setImage({
      id: `preview-${sequence.current}`,
      src,
      alt: label,
      width,
      height,
      caption: options.caption?.trim() || label,
    });
    setOpen(true);
  }, []);

  const context = useMemo(() => ({ openImage }), [openImage]);
  const images = image ? [image] : [];

  return (
    <ImagePreviewContext.Provider value={context}>
      {children}
      <ImageViewer
        images={images}
        value={open && image ? image.id : null}
        onValueChange={(id) => setOpen(Boolean(id))}
        label="图片预览"
        labels={{
          label: '图片预览',
          open: '查看大图：{alt}',
          close: '关闭图片预览',
          loadError: '图片加载失败',
          zoomIn: '放大图片',
          zoomOut: '缩小图片',
          panHelp: '放大后可拖动图片，或聚焦缩放按钮后使用方向键平移。',
        }}
      >
        <ImageViewerContent
          className="wb-image-viewer"
          header={(
            <>
              <span className="wb-image-viewer-label">图片预览</span>
              <ImageViewerClose />
            </>
          )}
        >
          <div className="wb-image-viewer-foot">
            <ImageViewerCaption />
          </div>
        </ImageViewerContent>
      </ImageViewer>
    </ImagePreviewContext.Provider>
  );
}
