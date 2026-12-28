package com.example.app

import com.aws.blocks.kotlin.Blocks
import com.aws.blocks.kotlin.BlocksClient
import com.aws.blocks.kotlin.BlocksRequest
import com.aws.blocks.kotlin.exceptions.TransportException
import com.aws.blocks.kotlin.json.BlocksJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement

public class Catalog(
  private val client: BlocksClient,
) {
  public suspend fun getItem(format: Format, mode: GetItem.Mode): Item {
    val request = BlocksRequest(method = "catalog.getItem", params = listOf(BlocksJson.encodeToJsonElement(format), BlocksJson.encodeToJsonElement(mode)), id = BlocksRequest.nextId())
    val result = client.execute(request)
    if (result is JsonNull) throw TransportException("Unexpected null result for catalog.getItem")
    return BlocksJson.decodeFromJsonElement(result)
  }

  public object GetItem {
    @Serializable
    public enum class Mode {
      @SerialName("v1.0")
      V10,
      @SerialName("16:9")
      `169`,
      @SerialName("C#")
      C,
      @SerialName("C++")
      C2,
      @SerialName("18+")
      _18,
      @SerialName("1 week")
      _1Week,
      @SerialName("a.b:c#d+e f")
      ABCDEF,
    }
  }
}

public val Blocks.catalog: Catalog
  get() = Catalog(client())
