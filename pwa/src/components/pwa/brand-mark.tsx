import brandMark from "@/lib/ui/brand-mark.json";

/** Pi Air D1-6 单色标识，颜色跟随界面上下文。 */
export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox={brandMark.viewBox} fill="currentColor" aria-hidden="true" focusable="false">
    {brandMark.paths.map((path) => <path key={path} d={path} />)}
  </svg>;
}
