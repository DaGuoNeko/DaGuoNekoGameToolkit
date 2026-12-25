#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>

// GUI 子系统，不创建窗口。只在本轮隔离工作目录中与测试脚本握手。
int WINAPI WinMain(HINSTANCE instance, HINSTANCE previous, LPSTR args, int show) {
    if (GetEnvironmentVariableW(L"MCDEV_PLUGINS", NULL, 0) ||
        GetEnvironmentVariableW(L"MCDEV_HOST_TOKEN", NULL, 0)) return 2;
    FILE *file = fopen("stub.pid", "w");
    if (!file) return 3;
    fprintf(file, "%lu", GetCurrentProcessId());
    fclose(file);
    for (int i = 0; i < 1200; ++i) {
        if (GetFileAttributesW(L"stub.stop") != INVALID_FILE_ATTRIBUTES) return 0;
        Sleep(50);
    }
    return 4;
}
