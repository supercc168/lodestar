#include <limits.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    const char *real_bin = "/Applications/Blender.app/Contents/MacOS/Blender.real";
    const char *home = getenv("HOME");
    if (!home || !home[0]) {
        struct passwd *pw = getpwuid(getuid());
        if (pw) home = pw->pw_dir;
    }
    if (home && home[0]) {
        char guard[PATH_MAX];
        int n = snprintf(guard, sizeof(guard), "%s/.local/bin/blender-guard", home);
        if (n > 0 && (size_t)n < sizeof(guard) && access(guard, X_OK) == 0) {
            execv(guard, argv);
        }
    }
    execv(real_bin, argv);
    perror("blender-shim execv failed");
    return 127;
}
