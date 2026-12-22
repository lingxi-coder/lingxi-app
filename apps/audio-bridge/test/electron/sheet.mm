// Local UI test addon only. It can see only the fixture's own NSApp.
// No Accessibility, global events, screen recording or other applications.
#import <Cocoa/Cocoa.h>
#include <node_api.h>

static void scan(NSView *view, NSMutableArray<NSString *> *text, NSMutableArray<NSButton *> *buttons) {
  if ([view isKindOfClass:NSTextField.class]) [text addObject:[(NSTextField *)view stringValue]];
  if ([view isKindOfClass:NSButton.class]) [buttons addObject:(NSButton *)view];
  for (NSView *v in view.subviews) scan(v, text, buttons);
}

static napi_value checkSheet(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value input, answer;
  int32_t action = -1;
  napi_get_cb_info(env, info, &count, &input, NULL, NULL);
  if (count) napi_get_value_int32(env, input, &action);
  int state = 0;
  for (NSWindow *owner in NSApp.windows) {
    if (![owner.title isEqualToString:@"LingXi · Isolated voice host"]) continue;
    NSWindow *sheet = owner.attachedSheet;
    if (!sheet) continue;
    state = 1;
    NSMutableArray *text = [NSMutableArray array], *buttons = [NSMutableArray array];
    scan(sheet.contentView, text, buttons);
    if (![text containsObject:@"Allow Planner to say this in the team call?"] ||
        ![text containsObject:@"Simulated proposal"]) continue;
    NSButton *allow = nil, *cancel = nil;
    for (NSButton *button in buttons) {
      if ([button.title isEqualToString:@"Allow"]) allow = button;
      if ([button.title isEqualToString:@"Cancel"]) cancel = button;
    }
    if (!allow || !cancel || !allow.enabled || !cancel.enabled || !sheet.isVisible) continue;
    // AppKit may clear the default cell when Escape and Return are both
    // assigned to Cancel. Return must never be bound to Allow.
    if ((sheet.defaultButtonCell && sheet.defaultButtonCell != cancel.cell) ||
        [allow.keyEquivalent isEqualToString:@"\r"]) {
      state = -1;
      break;
    }
    state = 2;
    if (action == 0 || action == 1) {
      NSView *view = sheet.contentView;
      NSBitmapImageRep *image = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
      if (image) {
        [view cacheDisplayInRect:view.bounds toBitmapImageRep:image];
        NSString *out = [NSProcessInfo.processInfo.environment[@"ROOM_UI_HOME"]
          stringByAppendingPathComponent:action == 1 ? @"approved.png" : @"rejected.png"];
        [[image representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:out atomically:YES];
      }
      [(action == 1 ? allow : cancel) performClick:nil];
    }
    break;
  }
  napi_create_int32(env, state, &answer);
  return answer;
}
NAPI_MODULE_INIT() {
  napi_value callback;
  napi_create_function(env, "checkSheet", NAPI_AUTO_LENGTH, checkSheet, NULL, &callback);
  return callback;
}
