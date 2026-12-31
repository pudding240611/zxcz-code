#pragma once

#include "HybridZxczHighlightsSpec.hpp"

namespace margelo::nitro::zxczhighlights {

class HybridZxczHighlights : public HybridZxczHighlightsSpec {
public:
  HybridZxczHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::zxczhighlights
