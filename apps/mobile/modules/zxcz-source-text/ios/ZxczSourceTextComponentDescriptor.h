#pragma once

#include "ZxczSourceTextShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using ZxczSourceTextComponentDescriptor =
    ConcreteComponentDescriptor<ZxczSourceTextShadowNode>;

void ZxczSourceTextSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
