#include <limits.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char *argv[]) {
    (void)argc;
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
        char upstream[PATH_MAX];
        n = snprintf(
            upstream,
            sizeof(upstream),
            "%s/.local/share/blender-guard/Blender.app/Contents/MacOS/Blender",
            home
        );
        if (n > 0 && (size_t)n < sizeof(upstream) && access(upstream, X_OK) == 0) {
            execv(upstream, argv);
        }
    }
    perror("blender-shim execv failed");
    return 127;
}
