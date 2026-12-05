import { describe, expect, test } from 'bun:test';
// Pulling in ActionExecutor drags the client's graphics modules, which touch
// `document` at import time; run this file on its own and it needs the shim.
import '../lite/dom-shim.js';
import { ActionExecutor } from './ActionExecutor.js';

describe('ActionExecutor interaction routing', () => {
    test('surfaces an unreachable route instead of reporting packet dispatch', () => {
        const client = {
            interactNpc: () => ({ success: false, reason: 'cant_reach' as const }),
            projectNpcToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'interactNpc',
            npcIndex: 42,
            optionIndex: 1,
            reason: 'test'
        });

        expect(result).toEqual({
            success: false,
            message: 'Failed to interact with NPC: cant_reach',
            phase: 'routing',
            reason: 'cant_reach'
        });
    });

    test('describes successful primitive interactions as dispatch, not completion', () => {
        const client = {
            interactLoc: () => ({ success: true as const }),
            projectTileToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'interactLoc',
            x: 3200,
            z: 3200,
            locId: 1,
            optionIndex: 1,
            reason: 'test'
        });

        expect(result).toMatchObject({ success: true, phase: 'dispatch' });
    });

    // #42: an unrouted dispatch is neither a failure nor a silent success. It
    // stays success:true (the Waterfall rope applies from 8 tiles away) but has
    // to be readable without inspecting `data`, because the sibling failure mode
    // - server discards the op - produces no message and no opRejectedCount.
    test('marks an unrouted dispatch with routed:false and a warning, keeping success true', () => {
        const client = {
            useItemOnLoc: () => ({ success: true as const, routed: false }),
            projectTileToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'useItemOnLoc',
            itemSlot: 3,
            x: 3084,
            z: 3360,
            locId: 152,
            reason: 'test'
        });

        expect(result).toMatchObject({
            success: true,
            phase: 'dispatch',
            routed: false,
            warning: 'client_refused_to_approach'
        });
        expect((result as { message: string }).message).toContain('unrouted');
    });

    test('a routed dispatch carries routed:true and no warning', () => {
        const client = {
            useItemOnLoc: () => ({ success: true as const, routed: true }),
            projectTileToScreen: () => null
        };
        const executor = new ActionExecutor(client as any);

        const result = executor.execute({
            type: 'useItemOnLoc',
            itemSlot: 3,
            x: 3084,
            z: 3360,
            locId: 152,
            reason: 'test'
        });

        expect(result).toMatchObject({ success: true, routed: true });
        expect((result as { warning?: string }).warning).toBeUndefined();
    });
});
