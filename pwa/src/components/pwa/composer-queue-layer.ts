import { createContext } from "react";

// undefined：独立队列在原位显示；null：Composer 的叠层目标尚未挂载。
export const ComposerQueueLayerContext = createContext<HTMLDivElement | null | undefined>(undefined);
