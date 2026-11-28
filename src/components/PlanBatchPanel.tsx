import React, {useState, useRef, useEffect, useCallback} from "react";
import {AdapterManager} from "../adapters/adapterManager";
import {GameType} from "../adapters/game";
import {mergeGoalInactive, getEntityCompletion, getGoalInactive} from "../adapters/common";

type Kind = "char" | "weap";
type TierKey = "char5" | "char4" | "weap5" | "weap4";
// all=该稀有度全部已激活（勾选）；none=全部未激活（不勾）；mixed=部分激活（半选）
type TierState = "all" | "none" | "mixed";

// 悬浮提示文案（原版面说明段落，收起为问号以免占版面）
const HINT =
    "勾选 = 激活该稀有度的规划（已达标角色/武器自动跳过并归入未激活）\n" +
    "取消勾选 = 取消该稀有度的规划\n" +
    "半选 = 该稀有度部分激活（点击即全部激活）\n" +
    "可连续调整多个，停止操作后统一提交并刷新";

// 规划批量操作面板：勾选即激活该稀有度的规划，取消勾选即取消该稀有度的规划。
// 不需要「执行」按钮——勾选框本身就是开关；已达标实体在任何方向下都归入未激活（激活时跳过、取消时清理）。
// 部分激活的稀有度以「半选」呈现，初始化只读取现有状态，不会统一或改写任何已有数据。
export function PlanBatchPanel() {
    const weaponGoalType = AdapterManager.getCurrentGameType() === GameType.HSR ? "cone" : "weapon";

    const [state, setState] = useState<Record<TierKey, TierState>>({
        char5: "none", char4: "none", weap5: "none", weap4: "none",
    });
    const [loading, setLoading] = useState(true);  // 初次读取当前真实激活状态
    const [saving, setSaving] = useState(false);   // 正在写入 inactive

    // 原生的 indeterminate 只能用 DOM 属性设置，故各挂一个 ref
    const char5Ref = useRef<HTMLInputElement>(null);
    const char4Ref = useRef<HTMLInputElement>(null);
    const weap5Ref = useRef<HTMLInputElement>(null);
    const weap4Ref = useRef<HTMLInputElement>(null);

    // 累积待提交的 inactive 变更；防抖合并，避免连勾多次触发多次写入 + 多次刷新确认
    const pendingRef = useRef<Record<string, boolean>>({});
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const goalTypeOf = useCallback(
        (kind: Kind) => (kind === "char" ? "character" as const : weaponGoalType),
        [weaponGoalType]
    );

    // 读取某稀有度的现有激活状态：全在 inactive→none；全不在→all；其余→mixed。
    // 纯读取，不改写任何数据。
    const readTierState = useCallback(async (kind: Kind, tier: number): Promise<TierState> => {
        const res = await getEntityCompletion(goalTypeOf(kind), [tier]);
        const all = [...res.completed, ...res.incomplete];
        if (!all.length) return "none"; // 该稀有度暂无目标实体 → 不勾选
        const inactive = new Set(await getGoalInactive());
        const inactiveCount = all.filter(id => inactive.has(id)).length;
        if (inactiveCount === all.length) return "none";
        if (inactiveCount === 0) return "all";
        return "mixed";
    }, [goalTypeOf]);

    // 初始化：回填真实状态（含半选），只读不改数据
    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const [char5, char4, weap5, weap4] = await Promise.all([
                    readTierState("char", 5),
                    readTierState("char", 4),
                    readTierState("weap", 5),
                    readTierState("weap", 4),
                ]);
                if (alive) setState({char5, char4, weap5, weap4});
            } catch (e) {
                console.warn("[规划批量] 读取当前激活状态失败，按未勾选展示", e);
            } finally {
                if (alive) setLoading(false);
            }
        })();
        return () => {
            alive = false;
            if (timerRef.current) clearTimeout(timerRef.current);
        };
    }, [readTierState]);

    // 把 mixed 同步到原生 indeterminate（checked=false 时靠它显示横杠）
    useEffect(() => {
        if (char5Ref.current) char5Ref.current.indeterminate = state.char5 === "mixed";
        if (char4Ref.current) char4Ref.current.indeterminate = state.char4 === "mixed";
        if (weap5Ref.current) weap5Ref.current.indeterminate = state.weap5 === "mixed";
        if (weap4Ref.current) weap4Ref.current.indeterminate = state.weap4 === "mixed";
    }, [state]);

    // 防抖提交：连勾多个稀有度只写一次 inactive、只弹一次刷新确认
    const scheduleCommit = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(async () => {
            const updates = pendingRef.current;
            pendingRef.current = {};
            if (!Object.keys(updates).length) return;
            setSaving(true);
            try {
                await mergeGoalInactive(updates);
            } catch (e) {
                console.error("[规划批量] 写入规划状态失败", e);
                alert("规划更新失败：" + ((e as any)?.message || e));
            } finally {
                setSaving(false);
            }
        }, 800);
    }, []);

    // 勾选变更：勾上=激活（跳过已达标）；取消勾选=取消规划。半选点击 → 按浏览器行为变全选（激活）
    const onToggle = async (key: TierKey, kind: Kind, tier: number, next: boolean) => {
        const prevState = state[key];
        setState(prev => ({...prev, [key]: next ? "all" : "none"}));
        try {
            const res = await getEntityCompletion(goalTypeOf(kind), [tier]);
            const updates = pendingRef.current;
            // 已达标：无论勾选与否都归入未激活（激活时跳过 + 清理规划）
            for (const id of res.completed) updates[id] = true;
            // 未达标：勾选=移出 inactive（激活）；取消=归入 inactive（取消规划）
            for (const id of res.incomplete) updates[id] = !next;
            scheduleCommit();
        } catch (e) {
            console.error("[规划批量] 计算目标达成情况失败", e);
            alert("读取目标状态失败：" + ((e as any)?.message || e));
            setState(prev => ({...prev, [key]: prevState})); // 回滚勾选
        }
    };

    const disabled = loading || saving;

    return (
        <div className="p-4 space-y-3">
            <div className="flex items-center gap-4">
                <span className="text-sm text-gray-300 w-10 shrink-0">角色</span>
                <label className="flex items-center gap-1 text-sm cursor-pointer select-none">
                    <input
                        ref={char5Ref}
                        type="checkbox"
                        checked={state.char5 === "all"}
                        disabled={disabled}
                        onChange={e => onToggle("char5", "char", 5, e.target.checked)}
                    />
                    <span className="text-orange-400 font-medium">橙色 (5★)</span>
                </label>
                <label className="flex items-center gap-1 text-sm cursor-pointer select-none">
                    <input
                        ref={char4Ref}
                        type="checkbox"
                        checked={state.char4 === "all"}
                        disabled={disabled}
                        onChange={e => onToggle("char4", "char", 4, e.target.checked)}
                    />
                    <span className="text-purple-400 font-medium">紫色 (4★)</span>
                </label>
                {/* 说明收成问号，悬停查看，避免占用版面 */}
                <span
                    title={HINT}
                    aria-label={HINT}
                    role="img"
                    className="ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-blue-400 bg-blue-500/25 text-[10px] font-bold leading-none text-blue-100 cursor-help select-none transition-colors hover:border-blue-300 hover:bg-blue-500/50 hover:text-white"
                >?</span>
            </div>
            <div className="flex items-center gap-4">
                <span className="text-sm text-gray-300 w-10 shrink-0">武器</span>
                <label className="flex items-center gap-1 text-sm cursor-pointer select-none">
                    <input
                        ref={weap5Ref}
                        type="checkbox"
                        checked={state.weap5 === "all"}
                        disabled={disabled}
                        onChange={e => onToggle("weap5", "weap", 5, e.target.checked)}
                    />
                    <span className="text-orange-400 font-medium">橙色 (5★)</span>
                </label>
                <label className="flex items-center gap-1 text-sm cursor-pointer select-none">
                    <input
                        ref={weap4Ref}
                        type="checkbox"
                        checked={state.weap4 === "all"}
                        disabled={disabled}
                        onChange={e => onToggle("weap4", "weap", 4, e.target.checked)}
                    />
                    <span className="text-purple-400 font-medium">紫色 (4★)</span>
                </label>
            </div>
            {(loading || saving) && (
                <p className="text-xs text-blue-300">
                    {loading ? "正在读取当前规划状态..." : "正在应用变更..."}
                </p>
            )}
        </div>
    );
}
