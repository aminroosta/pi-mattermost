import {
  AssistantMessageComponent,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  InteractiveMode,
  ToolExecutionComponent,
  UserMessageComponent,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolDefinition,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  sliceByColumn,
  stripTerminalSequences,
  Text,
  TruncatedText,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

const displayText = (text: string) =>
  stripTerminalSequences(text).replace(/\r/g, "").replace(/\t/g, "   ");

function callText(text: string, expanded = false): Component {
  if (expanded) return new Text(text, 0, 0);
  const line = text.replace(/\n/g, " ");
  const length = visibleWidth(line);
  let cached: { width: number; lines: string[] } | undefined;
  return {
    invalidate() { cached = undefined; },
    render(width) {
      if (cached?.width === width) return cached.lines;
      const left = Math.ceil((width - 3) / 2);
      const right = width - 3 - left;
      const lines = [length <= width || width <= 3
        ? truncateToWidth(line, width)
        : sliceByColumn(line, 0, left, true) + "..." + sliceByColumn(line, length - right, right, true)];
      cached = { width, lines };
      return lines;
    },
  };
}

function fileCall(name: string, path: string, theme: Theme, expanded = false) {
  return callText(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", displayText(path))}`, expanded);
}

function outputTail(output: string, theme: Theme, isError = false): Component {
  const container = new Container();
  output = displayText(output).trimEnd();
  if (!output) return container;
  // Avoid splitting the entire output just to show its last five lines.
  let start = output.length;
  for (let lines = 0; lines < 5 && start >= 0; lines++) {
    start = start > 0 ? output.lastIndexOf("\n", start - 1) : -1;
  }
  for (const line of output.slice(start + 1).split("\n")) {
    container.addChild(new TruncatedText(theme.fg(isError ? "error" : "toolOutput", line)));
  }
  return container;
}

function thinkingLabel(thinking: string): string | undefined {
  let label: string | undefined;
  // Only complete, standalone Codex summary headings; never reasoning prose.
  for (const match of thinking.matchAll(/^[ \t]*\*\*([^\r\n]+?)\*\*[ \t]*\r?$/gm)) {
    const text = stripTerminalSequences(match[1])
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
    if (text) label = text;
  }
  return label;
}

function installUi(compactCalls: WeakSet<object>): () => void {
  const restores: Array<() => void> = [];
  function patch<T, K extends keyof T>(target: T, key: K, wrap: (original: T[K]) => T[K]) {
    const original = target[key];
    target[key] = wrap(original);
    restores.push(() => { target[key] = original; });
  }

  // Pi has no public controls for transcript padding or toggle notices.
  const interactive = InteractiveMode.prototype as unknown as {
    showStatus(message: string): void;
    ui: { requestRender(): void };
  };
  patch(interactive, "showStatus", original => function (this: typeof interactive, message) {
    if (message === "Tool output: expanded" || message === "Tool output: collapsed") {
      this.ui.requestRender();
    } else original.call(this, message);
  });

  type ToolBox = { paddingX: number; paddingY: number; invalidate(): void };
  const paddedBoxes: Array<{ box: WeakRef<ToolBox>; x: number; y: number }> = [];
  const toolSpacer = new WeakSet<ToolExecutionComponent>();
  patch(ToolExecutionComponent.prototype, "render", original => function (this: ToolExecutionComponent, width) {
    const tool = this as unknown as {
      toolName: string;
      expanded: boolean;
      toolDefinition?: Pick<ToolDefinition, "renderCall">;
      contentBox: ToolBox;
    };
    const compact = tool.toolDefinition?.renderCall && compactCalls.has(tool.toolDefinition.renderCall);
    // Reuse Pi's status-colored shell instead of wrapping every renderer.
    if (compact && (tool.contentBox.paddingX || tool.contentBox.paddingY)) {
      paddedBoxes.push({ box: new WeakRef(tool.contentBox), x: tool.contentBox.paddingX, y: tool.contentBox.paddingY });
      tool.contentBox.paddingX = tool.contentBox.paddingY = 0;
      tool.contentBox.invalidate();
    }
    let lines = original.call(this, width);
    toolSpacer.delete(this);
    if (compact && !tool.expanded && lines[0] === "") {
      toolSpacer.add(this);
      lines = lines.slice(1);
    }
    // Pi appends image rows outside the result renderer; collapse those too.
    return compact && !tool.expanded && tool.toolName === "codemode" ? lines.slice(0, 1) : lines;
  });
  patch(ToolExecutionComponent.prototype, "handleMouse", original => function (this: ToolExecutionComponent, event) {
    return original.call(this, toolSpacer.has(this)
      ? { ...event, y: event.y + 1, height: event.height + 1 } : event);
  });

  patch(AssistantMessageComponent.prototype, "updateContent", original => function (this: AssistantMessageComponent, message, isStreaming) {
    const state = this as unknown as {
      hideThinkingBlock: boolean;
      hiddenThinkingLabel: string;
      lastMessage?: typeof message;
    };
    if (state.hideThinkingBlock && state.hiddenThinkingLabel === "") {
      // Remove hidden-thinking spacers only from the view; Ctrl+T keeps the source.
      original.call(this, { ...message, content: message.content.filter(block => block.type !== "thinking") }, isStreaming);
      state.lastMessage = message;
    } else original.call(this, message, isStreaming);
  });

  const userPadding = new WeakSet<UserMessageComponent>();
  patch(UserMessageComponent.prototype, "render", original => function (this: UserMessageComponent, width) {
    const lines = original.call(this, width);
    userPadding.delete(this);
    if (lines.length < 3 || stripTerminalSequences(lines[0]).trim()
      || stripTerminalSequences(lines[lines.length - 1]).trim()) return lines;
    const content = lines.slice(1, -1);
    // Preserve shell-integration markers while moving the first content row up.
    content[0] = (lines[0].match(/^\x1b\]133;A\x07/)?.[0] ?? "") + content[0];
    const end = lines[lines.length - 1].match(/^\x1b\]133;B\x07\x1b\]133;C\x07/)?.[0] ?? "";
    content.push(`${end}\x1b[49m${" ".repeat(width)}`);
    userPadding.add(this);
    return content;
  });
  patch(UserMessageComponent.prototype, "handleMouse", original => function (this: UserMessageComponent, event) {
    return original.call(this, userPadding.has(this)
      ? { ...event, y: event.y + 1, height: event.height + 1 } : event);
  });
  return () => {
    for (const restore of restores.reverse()) restore();
    for (const { box, x, y } of paddedBoxes) {
      const target = box.deref();
      if (target) {
        target.paddingX = x;
        target.paddingY = y;
        target.invalidate();
      }
    }
  };
}

export default function (pi: ExtensionAPI) {
  const compactCalls = new WeakSet<object>();
  const registerTool: ExtensionAPI["registerTool"] = tool => {
    if (tool.renderCall) compactCalls.add(tool.renderCall);
    pi.registerTool({ ...tool, renderShell: "default" });
  };
  const codemode: ToolRenderers = {
    renderShell: "default",
    renderCall(args, theme, { expanded }) {
      const code = args && typeof args === "object" && "code" in args ? args.code : "";
      return callText(theme.fg("toolTitle", theme.bold(displayText(typeof code === "string" ? code : ""))), expanded);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (!expanded || isPartial) return new Container();
      const [first, ...rest] = result.content;
      const hasHeader = first?.type === "text" && /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/.test(first.text);
      const output = (hasHeader ? rest : result.content)
        .filter(block => block.type === "text").map(block => block.text).join("\n");
      return outputTail(output, theme, context.isError);
    },
  };
  compactCalls.add(codemode.renderCall!);
  pi.registerToolRenderer((toolName, next) => toolName === "codemode" ? codemode : next());

  let restoreUi: (() => void) | undefined;
  let lastLabel: string | undefined;
  const setWorking = (ctx: ExtensionContext, label?: string) => {
    if (ctx.mode !== "tui" || label === lastLabel) return;
    lastLabel = label;
    ctx.ui.setWorkingMessage(label);
  };
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    restoreUi ??= installUi(compactCalls);
    ctx.ui.setHiddenThinkingLabel("");
    setWorking(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    setWorking(ctx);
    if (!restoreUi) return;
    restoreUi();
    restoreUi = undefined;
    if (ctx.mode === "tui") ctx.ui.setHiddenThinkingLabel();
  });
  const resetWorking = (_event: unknown, ctx: ExtensionContext) => setWorking(ctx);
  const resetAssistant = (event: { message: { role: string } }, ctx: ExtensionContext) => {
    if (event.message.role === "assistant") setWorking(ctx);
  };
  pi.on("agent_start", resetWorking);
  pi.on("agent_settled", resetWorking);
  pi.on("tool_execution_start", resetWorking);
  pi.on("message_start", resetAssistant);
  pi.on("message_end", resetAssistant);
  pi.on("message_update", (event, ctx) => {
    if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
    const stream = event.assistantMessageEvent;
    if (stream.type === "thinking_start") setWorking(ctx);
    if (stream.type === "thinking_start" || stream.type === "thinking_delta" || stream.type === "thinking_end") {
      const block = event.message.content[stream.contentIndex];
      const label = block?.type === "thinking" ? thinkingLabel(block.thinking) : undefined;
      if (label) setWorking(ctx, label);
    } else setWorking(ctx); // Text/tool snapshots still contain stale thinking.
  });

  const cwd = process.cwd();
  const edit = createEditToolDefinition(cwd);
  registerTool({
    ...edit,
    renderCall(args, theme, { expanded }) {
      return fileCall("edit", args.path ?? "", theme, expanded);
    },
    renderResult(result, options, theme, context) {
      return options.expanded || context.isError
        ? edit.renderResult!(result, options, theme, context) : new Container();
    },
  });
  const write = createWriteToolDefinition(cwd);
  registerTool({
    ...write,
    renderCall(args, theme, context) {
      return context.expanded
        ? write.renderCall!(args, theme, { ...context, lastComponent: context.lastComponent instanceof Text ? context.lastComponent : undefined })
        : fileCall("write", args.path ?? "", theme);
    },
  });
  const read = createReadToolDefinition(cwd);
  registerTool({
    ...read,
    description: read.description + " Scripts receive a string for text files, or an array of text/image blocks for images. Forward image blocks with image(block), and text blocks with text(block.text); never print base64 data.",
    outputSchema: Type.Union([
      Type.String(),
      Type.Array(Type.Union([
        Type.Object({ type: Type.Literal("text"), text: Type.String() }),
        Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
      ])),
    ]),
    async execute(...args: Parameters<typeof read.execute>) {
      const result = await read.execute(...args);
      return {
        ...result,
        structuredContent: result.content.some(block => block.type === "image")
          ? result.content.map(block => ({ ...block }))
          : result.content.filter(block => block.type === "text").map(block => block.text).join("\n"),
      };
    },
    renderCall(args, theme, context) {
      if (context.expanded) return read.renderCall!(args, theme, { ...context, lastComponent: context.lastComponent instanceof Text ? context.lastComponent : undefined });
      const start = args.offset ?? 1;
      const range = args.offset == null && args.limit == null
        ? "" : `:${start}${args.limit == null ? "" : `-${start + args.limit - 1}`}`;
      return fileCall("read", `${args.path ?? ""}${range}`, theme);
    },
    renderResult(result, options, theme, context) {
      return read.renderResult!(result, { ...options, expanded: options.expanded && context.isError }, theme, context);
    },
  });
}
