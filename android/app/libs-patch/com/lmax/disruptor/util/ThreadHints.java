package com.lmax.disruptor.util;

/**
 * LMAX Disruptor 的 ThreadHints 原始实现通过 MethodHandle.invokeExact 调用 Java 9 的
 * Thread.onSpinWait()，D8 要求 min-api >= 26 才允许 invokeExact，而本项目最低支持
 * Android 7（API 24）。原实现里找不到 Thread.onSpinWait 时本来也是空操作，Android 7
 * 的 java.lang.Thread 也没有 onSpinWait，所以这里换成一个等价的空实现。
 *
 * 重新生成 libs/librespot-1.6.5.jar 时如果覆盖了本类，用 javac --release 8 编译本文件后
 * `jar uf librespot-1.6.5.jar com/lmax/disruptor/util/ThreadHints.class` 替换回去。
 */
public final class ThreadHints {
    private ThreadHints() {
    }

    public static void onSpinWait() {
        // no-op：与原始实现在没有 Thread.onSpinWait 的运行时上的行为一致
    }
}
