#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface ZxczSourceTextManager : RCTViewManager
@end

@implementation ZxczSourceTextManager

RCT_EXPORT_MODULE(ZxczSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface ZxczSourceTextRunManager : RCTViewManager
@end

@implementation ZxczSourceTextRunManager

RCT_EXPORT_MODULE(ZxczSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
