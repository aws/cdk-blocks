package com.example.app

import kotlin.Boolean
import kotlin.Int
import kotlin.String
import kotlin.collections.List
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder

@Serializable(with = Format.Serializer::class)
public sealed class Format {
  public abstract val `value`: String

  public data object V10 : Format() {
    override val `value`: String = "v1.0"
  }

  public data object `169` : Format() {
    override val `value`: String = "16:9"
  }

  public data object C : Format() {
    override val `value`: String = "C#"
  }

  public data object C2 : Format() {
    override val `value`: String = "C++"
  }

  public data object _18 : Format() {
    override val `value`: String = "18+"
  }

  public data object _1Week : Format() {
    override val `value`: String = "1 week"
  }

  public data object ABCDEF : Format() {
    override val `value`: String = "a.b:c#d+e f"
  }

  public data class Unknown(
    override val `value`: String,
  ) : Format()

  public companion object {
    public val entries: List<Format> by lazy { listOf(V10, `169`, C, C2, _18, _1Week, ABCDEF) }

    public fun fromValue(`value`: String): Format = entries.firstOrNull { it.value == value } ?: Unknown(value)
  }

  public object Serializer : KSerializer<Format> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("com.example.app.Format", PrimitiveKind.STRING)

    override fun serialize(encoder: Encoder, `value`: Format) {
      encoder.encodeString(value.value)
    }

    override fun deserialize(decoder: Decoder): Format = fromValue(decoder.decodeString())
  }
}

@Serializable
public data class Item(
  @SerialName("file.name")
  public val fileName: String,
  @SerialName("ns:key")
  public val nsKey: String? = null,
  @SerialName("c#")
  public val c: String? = null,
  @SerialName("a+b")
  public val aB: Int? = null,
  @SerialName("with space")
  public val withSpace: Boolean? = null,
  public val format: Format,
  public val mode: Mode? = null,
) {
  @Serializable(with = Mode.Serializer::class)
  public sealed class Mode {
    public abstract val `value`: String

    public data object V10 : Mode() {
      override val `value`: String = "v1.0"
    }

    public data object `169` : Mode() {
      override val `value`: String = "16:9"
    }

    public data object C : Mode() {
      override val `value`: String = "C#"
    }

    public data object C2 : Mode() {
      override val `value`: String = "C++"
    }

    public data object _18 : Mode() {
      override val `value`: String = "18+"
    }

    public data object _1Week : Mode() {
      override val `value`: String = "1 week"
    }

    public data object ABCDEF : Mode() {
      override val `value`: String = "a.b:c#d+e f"
    }

    public data class Unknown(
      override val `value`: String,
    ) : Mode()

    public companion object {
      public val entries: List<Mode> by lazy { listOf(V10, `169`, C, C2, _18, _1Week, ABCDEF) }

      public fun fromValue(`value`: String): Mode = entries.firstOrNull { it.value == value } ?: Unknown(value)
    }

    public object Serializer : KSerializer<Mode> {
      override val descriptor: SerialDescriptor =
          PrimitiveSerialDescriptor("com.example.app.Mode", PrimitiveKind.STRING)

      override fun serialize(encoder: Encoder, `value`: Mode) {
        encoder.encodeString(value.value)
      }

      override fun deserialize(decoder: Decoder): Mode = fromValue(decoder.decodeString())
    }
  }
}
