#import <UIKit/UIKit.h>
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>

// Declared in MastgTest.swift.
@protocol SelfCheck
- (BOOL)isTampered;
@end

// volatile, so that the compiler doesn't replace the call of is_tampered() by its result.
static volatile int tampered = 1;

__attribute__((noinline, visibility("default"))) int is_tampered(void) { return tampered; }

__attribute__((noinline)) static void check_on_launch(void)
{
    id<SelfCheck> selfCheck = [NSClassFromString(@"MastgSelfCheck") new];
    if ([selfCheck isTampered])
    {
        exit(1);
    }
}

// Runs while the app's binary loads, before main().
__attribute__((constructor)) static void check_on_load(void)
{
    if (is_tampered())
    {
        kill(getpid(), SIGKILL);
    }
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                    object:nil
                                                     queue:nil
                                                usingBlock:^(NSNotification *notification) {
                                                  check_on_launch();
                                                }];
}
