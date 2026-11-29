// Skill-dialog batching: pick how many, not just what.
//
//   const made = await makeQuantity({ bot, sdk, product: 'Long Bow', quantity: 10 });
//
// Every make-X skill dialog in this build publishes **four buttons per product**:
//
//   Make X | Make 10 | Make 5 | <the product's own name>
//
// (measured, `fletch_probe.ts`: fletching arrow shafts are options 1-4, short bow 5-8, long bow
// 9-12). The named button is always "make 1", so the SDK's product resolver — which matches by
// name, correctly, because names are the only stable labels — can only ever make one item per
// dialog. That costs a full re-open for every item: measured 231 ticks per bow at the
// single-item rate versus 37-47 ticks for ten through the quantity button.
//
// Above 10 there is no button: "Make X" opens a numeric prompt (`ServerProt.P_COUNTDIALOG`),
// which the lite client tracks (`lite/protocol/incoming.ts`) and `sdk.sendCountDialog` answers
// with `RESUME_P_COUNTDIALOG` (opcode 180). That is the same path as Withdraw-X/Deposit-X, so
// arbitrary quantities are available headlessly — measured: `sendCountDialog(12)` on a Make X
// click returned "Submitted 12 to count dialog" and fletched what the pack allowed.
//
// This helper finds the product group by its name, then clicks the quantity button that belongs
// to *that* group (the product's index minus 3, 2 or 1 for Make X / Make 10 / Make 5), waits for
// the dialog to close or the input to run out, and reports what actually happened.

import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';

export type MakeResult = {
    /** Products the batch turned out, from the dialog labels (e.g. "Long Bow"). */
    product: string;
    /** Quantity requested (via a Make X count dialog when > 10). */
    quantity: number;
    xpGained: number;
    ticks: number;
    /** Inventory count of the product before/after, when the product is an inventory item. */
    madeBefore: number;
    madeAfter: number;
    /** True when the batch ended because the inputs ran out (the expected outcome). */
    inputsExhausted: boolean;
};

const QUANTITY_LABEL: Record<1 | 5 | 10, RegExp> = {
    1: /^make\s*1$/i,
    5: /^make\s*5$/i,
    10: /^make\s*10$/i,
};

const isQuantity = (text: string) => /^make\s+(x|\d+)$/i.test(text.trim());

/**
 * Open the skill dialog for (item A on item B) and click the quantity button belonging to the
 * product group whose label matches `product`.
 *
 * Returns null when the dialog could not be opened — the caller decides whether that is fatal
 * (no knife, no logs) or a rotation issue.
 */
export async function openSkillDialog(bot: BotActions, sdk: BotSDK, sourceSlot: number, targetSlot: number): Promise<boolean> {
    const send = await sdk.sendUseItemOnItem(sourceSlot, targetSlot);
    if (!send.success) return false;
    try {
        await sdk.waitForCondition(s => s.dialog.isOpen || !!s.interface?.isOpen, 5000);
        return true;
    } catch {
        return false;
    }
}

/**
 * The four-button group for a product, from a flat option list. Exported for the test that pins
 * the layout measured from a live fletching dialog (`fletch_probe.ts`).
 */
export function groupFor(options: Array<{ index: number; text: string }>, product: string): Array<{ index: number; text: string }> | null {
    const want = product.trim().toLowerCase();
    const named = options.findIndex(o => !isQuantity(o.text) && o.text.trim().toLowerCase().includes(want));
    if (named < 0) return null;
    // The group is (Make X, Make 10, Make 5, <name>); walk back over the quantity buttons.
    let start = named;
    while (start > 0 && isQuantity(options[start - 1]!.text)) start--;
    return options.slice(start, named + 1);
}

/**
 * Make up to `quantity` of `product` in one dialog, then report the effect.
 *
 * The effect is xp + product count, never the click: a make-10 that the server discards (no
 * inputs, level too low) leaves the dialog open with no xp, which would otherwise look like a
 * successful call.
 */
export async function makeQuantity(opts: {
    bot: BotActions;
    sdk: BotSDK;
    product: string;
    /** 1/5/10 click their own button; anything above 10 goes through Make X + the count dialog. */
    quantity: number;
    sourceSlot: number;
    targetSlot: number;
    /** Skill to measure (default Fletching). */
    skill?: string;
    /** Abort if no xp for this many ticks. */
    stallTicks?: number;
    productPattern?: RegExp;
}): Promise<MakeResult | null> {
    const { bot, sdk, product, quantity } = opts;
    const skill = opts.skill ?? 'Fletching';
    const stallTicks = opts.stallTicks ?? 60;
    const productRe = opts.productPattern ?? new RegExp(product.trim().replace(/\s+/g, '\\s+'), 'i');
    const xpOf = (name: string) => sdk.getSkill(name)?.experience ?? 0;
    const countOf = (re: RegExp) =>
        (sdk.getState()?.inventory ?? []).filter(i => re.test(i.name)).reduce((n, i) => n + i.count, 0);

    const xp0 = xpOf(skill);
    const before = countOf(productRe);
    const tick0 = sdk.getState()?.tick ?? 0;

    if (!(await openSkillDialog(bot, sdk, opts.sourceSlot, opts.targetSlot))) return null;

    const st = sdk.getState();
    const options = ((st?.dialog?.isOpen ? st.dialog.options : st?.interface?.options) ?? []).map(o => ({ index: o.index, text: String(o.text) }));
    const group = groupFor(options, product);
    if (!group) {
        await sdk.sendCloseModal().catch(() => null);
        return null;
    }
    // Above 10 there is no button: click Make X and answer the numeric prompt the server opens
    // (`P_COUNTDIALOG` → `sdk.sendCountDialog`, client opcode RESUME_P_COUNTDIALOG). The lite
    // client tracks the prompt in `lite/protocol/incoming.ts`, so this works headlessly.
    const button =
        quantity > 10
            ? group.find(o => /^make\s*x$/i.test(o.text.trim()))
            : (group.find(o => QUANTITY_LABEL[quantity as 1 | 5 | 10].test(o.text.trim())) ?? group[group.length - 1]!);
    if (!button) return null;
    if (st?.dialog?.isOpen) await sdk.sendClickDialog(button.index);
    else await sdk.clickInterfaceOption({ index: button.index, text: button.text } as never);
    if (quantity > 10) {
        // The prompt arrives a tick or two after the click; retry briefly rather than firing the
        // count at a client that has not opened the dialog yet.
        let sent = false;
        for (let attempt = 0; attempt < 6 && !sent; attempt++) {
            await sdk.waitForTicks(1).catch(() => null);
            const res = await sdk.sendCountDialog(quantity).catch(() => null);
            sent = !!res?.success;
        }
        if (!sent) {
            await sdk.sendCloseModal().catch(() => null);
            return null;
        }
    }

    // Wait for the batch to finish: xp stops moving and either the dialog closed or the inputs
    // are gone. Bounded by the stall guard so a wedged dialog cannot eat the session.
    let lastXp = xpOf(skill);
    let lastXpTick = tick0;
    for (;;) {
        await sdk.waitForTicks(2).catch(() => null);
        const now = sdk.getState();
        if (!now) break;
        const xp = xpOf(skill);
        if (xp > lastXp) {
            lastXp = xp;
            lastXpTick = now.tick;
        }
        const open = !!now.dialog?.isOpen || !!now.interface?.isOpen;
        if (!open) break;
        if (now.tick - lastXpTick > stallTicks) break;
    }
    if (sdk.getState()?.dialog?.isOpen || sdk.getState()?.interface?.isOpen) await sdk.sendCloseModal().catch(() => null);

    const end = sdk.getState();
    return {
        product,
        quantity,
        xpGained: xpOf(skill) - xp0,
        ticks: (end?.tick ?? tick0) - tick0,
        madeBefore: before,
        madeAfter: countOf(productRe),
        inputsExhausted: !(end?.inventory ?? []).some(i => /logs$/i.test(i.name)),
    };
}
