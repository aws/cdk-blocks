---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`untrustedOutput: true` now catches a delimiter or nonce lookalike split by any invisible format character or default-ignorable code point (Unicode `Cf` and `Default_Ignorable_Code_Point`), not only by the zero-width, bidirectional and variation-selector characters it listed before. Characters such as U+1D173 (musical symbol begin beam) or U+FFF9 (interlinear annotation anchor) no longer let a lookalike closing tag reach the model. Text without a lookalike still reaches the model unchanged.
