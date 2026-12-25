import { FileText, Minimize2, Pencil, Puzzle, RefreshCw, Sparkles } from "lucide-react";
import type { ComposerCommand } from "@/lib/pwa/composer-slash-commands";

const icons = { compact: Minimize2, reload: RefreshCw, name: Pencil, skill: Sparkles, prompt: FileText, extension: Puzzle };

export function ComposerCommandIcon({ command }: { command: ComposerCommand }) {
  const Icon = icons[command.source === "builtin" ? command.name : command.source];
  return <Icon size={16} aria-hidden="true" />;
}
