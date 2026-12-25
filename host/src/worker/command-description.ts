import { commandDescriptionSchema } from '@pi-deck/protocol/session';

// 命令说明可能是技术文档。只拦截有凭据特征的值和赋值，不禁止讨论 UI token 或长技能名。
const keyValue = /(?:\bsk-[a-z0-9_-]{8,}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu;
const authentication = /(?:\bbearer\s+\S|:\/\/[^/\s]*@)/iu;
const assignment = /(?:password|passwd|secret|api[ _-]?key|token|authorization|cookie|private[ _-]?key|密码|口令|密钥|令牌|凭据)["']?\s*[:=：]\s*\S/iu;
// 仅在路径判定时排除明确的文档链接和命令。含凭据的值仍检查整段，含糊的 /xxx 不放行。
const documentationLink = /\bhttps:\/\/(?:[a-z\d-]+\.)+[a-z]{2,}(?:\/[a-z\d._~-]*)*(?:#[a-z\d._~-]+)?(?=[.,;:!?]?(?:$|[\s`'"，。；：、）)]))/giu;
const localPath = /(?:\\|\b[a-z]:\/|(?:^|[^\w.\-}])\/(?!(?:compact|name|reload|new|skill:[a-z\d-]+)(?=[.,;:!?]?(?:$|[\s`'"，。；：、）)])))\S)/iu;

export function commandDescription(value: unknown, templateBody?: string): string | undefined {
  const description = commandDescriptionSchema.safeParse(value).data;
  if (!description || keyValue.test(description) || authentication.test(description) || assignment.test(description)
    || localPath.test(description.replace(documentationLink, ' '))) return;
  if (templateBody !== undefined) {
    // Pi 1.10.0 没有标明来源；无法与 SDK 的正文回退值区分时宁可不展示。
    const line = templateBody.split('\n').find((part) => part.trim());
    if (line && description === (line.length > 60 ? `${line.slice(0, 60)}...` : line)) return;
  }
  return description;
}
