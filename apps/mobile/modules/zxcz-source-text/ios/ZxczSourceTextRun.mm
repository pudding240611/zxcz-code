#import "ZxczSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "ZxczSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/ZxczSourceTextSpec/Props.h>
#import <react/renderer/components/ZxczSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface ZxczSourceTextRun () <RCTZxczSourceTextRunViewProtocol>

@end

@implementation ZxczSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      ZxczSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const ZxczSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<ZxczSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<ZxczSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> ZxczSourceTextRunCls(void) {
  return ZxczSourceTextRun.class;
}

@end
