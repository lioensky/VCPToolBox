import { describe, it, expect } from "vitest";
import { useDialogueDraft } from "../src/features/contextDialogue";

describe("上下文对话预注入", () => {
  it("切换编辑不切换启用项，整套仅有一个深度，按界面顺序保存", () => {
    const d = useDialogueDraft();
    d.addPreset();
    const one = d.selected.value!;
    d.config.value.activeId = one.id;
    one.depth = 2;
    d.addMessage("assistant");
    d.addMessage("user");
    one.messages[0].content = "A";
    one.messages[1].content = "U";
    d.move(1, -1);
    one.messages[1].enabled = false;
    d.addPreset();
    expect(d.config.value.activeId).toBe(one.id);
    expect(d.selected.value?.id).not.toBe(one.id);
    const snapshot = JSON.parse(JSON.stringify(d.config.value));
    const next = useDialogueDraft();
    next.load(snapshot);
    expect(next.selected.value).toEqual({
      ...one,
      messages: [
        { role: "user", content: "U", enabled: true },
        { role: "assistant", content: "A", enabled: false },
      ],
    });
    next.removePreset();
    expect(next.config.value.activeId).toBeNull();
    expect(next.config.value.presets).toHaveLength(1);
  });
});

it("renders the literal activation token accepted by VCP", async () => {
  const { createSSRApp } = await import("vue");
  const { renderToString } = await import("vue/server-renderer");
  const { default: View } = await import("../src/views/ContextDialogue.vue");
  const html = await renderToString(createSSRApp(View));
  expect(html.match(/<code\b[^>]*>([^<]*)<\/code>/)?.[1]).toBe(
    "{{VCPContextPreset}}",
  );
});

it('checks every preset for an enabled custom row without a shared role', () => {
  const d = useDialogueDraft(); d.addPreset(); const a=d.selected.value!; a.name='A';
  d.addMessage('custom'); d.addPreset(); d.selected.value!.name='B';
  expect(d.missingCustomRole.value?.id).toBe(a.id);
  a.messages[0].enabled=false; expect(d.missingCustomRole.value).toBeUndefined();
  a.messages[0].enabled=true; a.customRole='   '; expect(d.missingCustomRole.value?.id).toBe(a.id);
  a.customRole='Narrator'; expect(d.missingCustomRole.value).toBeUndefined();
  expect(d.selected.value!.customRole || '').toBe('');
});
