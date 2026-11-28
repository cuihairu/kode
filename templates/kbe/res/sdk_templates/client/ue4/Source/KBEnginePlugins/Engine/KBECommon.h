// Fill out your copyright notice in the Description page of Project Settings.


#pragma once

#include "KBVar.h"
#include "EngineGlobals.h"
#include "Engine/Engine.h"
#include "GameFramework/Actor.h"
#include "KBECommon.generated.h"

namespace KBEngine
{

DECLARE_LOG_CATEGORY_EXTERN(LogKBEngine, Log, All);

}
#define KBE_ASSERT check

typedef uint16 MessageID;
typedef uint16 MessageLength;
typedef uint32 MessageLengthEx;
typedef int32 ENTITY_ID;
typedef uint32 SPACE_ID;
typedef uint64 DBID;
typedef TArray<uint8> ByteArray;
typedef TMap<FString, KBEngine::KBVar> KB_FIXED_DICT;
typedef TArray<KBEngine::KBVar> KB_ARRAY;

#define KBE_FLT_MAX FLT_MAX

/** Safely free a pointer's memory */
#define KBE_SAFE_RELEASE(i)									\
	if (i)													\
		{													\
			delete i;										\
			i = NULL;										\
		}

/** Safely free a pointer array's memory */
#define KBE_SAFE_RELEASE_ARRAY(i)							\
	if (i)													\
		{													\
			delete[] i;										\
			i = NULL;										\
		}

USTRUCT(BlueprintType)
struct FKServerErr
{
	GENERATED_USTRUCT_BODY()

	FKServerErr()
	: name()
	, descr()
	, id(0)
	{
	}

	UPROPERTY(Category = ServerErr, BlueprintReadWrite, EditAnywhere)
	FString name;

	UPROPERTY(Category = ServerErr, BlueprintReadWrite, EditAnywhere)
	FString descr;

	UPROPERTY(Category = ServerErr, BlueprintReadWrite, EditAnywhere)
	int32 id;
};

// Client type
// http://www.kbengine.org/docs/programming/clientsdkprogramming.html
// http://www.kbengine.org/cn/docs/programming/clientsdkprogramming.html
UENUM(BlueprintType)
enum class EKCLIENT_TYPE : uint8
{
	CLIENT_TYPE_UNKNOWN		UMETA(DisplayName = "unknown"),
	CLIENT_TYPE_MOBILE		UMETA(DisplayName = "Mobile"),
	CLIENT_TYPE_WIN			UMETA(DisplayName = "Windows"),
	CLIENT_TYPE_LINUX		UMETA(DisplayName = "Linux"),
	CLIENT_TYPE_MAC			UMETA(DisplayName = "Mac"),
	CLIENT_TYPE_BROWSER		UMETA(DisplayName = "Browser"),
	CLIENT_TYPE_BOTS		UMETA(DisplayName = "Bots"),
	CLIENT_TYPE_MINI		UMETA(DisplayName = "Mini"),
};

// Encrypted communication type
UENUM(BlueprintType)
enum class NETWORK_ENCRYPT_TYPE : uint8
{
	ENCRYPT_TYPE_NONE			UMETA(DisplayName = "None"),
	ENCRYPT_TYPE_BLOWFISH		UMETA(DisplayName = "Blowfish"),
};

// Network message type
enum NETWORK_MESSAGE_TYPE
{
	NETWORK_MESSAGE_TYPE_COMPONENT = 0,		// component message
	NETWORK_MESSAGE_TYPE_ENTITY = 1,		// entity message
};

enum ProtocolType
{
	PROTOCOL_TCP = 0,
	PROTOCOL_UDP = 1,
};

enum EntityDataFlags
{
	ED_FLAG_UNKOWN = 0x00000000,			// undefined
	ED_FLAG_CELL_PUBLIC = 0x00000001,		// broadcast to all relevant cells
	ED_FLAG_CELL_PRIVATE = 0x00000002,		// current cell
	ED_FLAG_ALL_CLIENTS = 0x00000004,		// cell broadcast plus all clients
	ED_FLAG_CELL_PUBLIC_AND_OWN = 0x00000008, // cell broadcast plus own client
	ED_FLAG_OWN_CLIENT = 0x00000010,		// current cell and client
	ED_FLAG_BASE_AND_CLIENT = 0x00000020,	// base and client
	ED_FLAG_BASE = 0x00000040,				// current base
	ED_FLAG_OTHER_CLIENTS = 0x00000080,		// cell broadcast plus other clients
};

// Bytes taken up by extra encryption bookkeeping (length + padding)
#define ENCRYPTTION_WASTAGE_SIZE			(1 + 7)

#define PACKET_MAX_SIZE						1500
#ifndef PACKET_MAX_SIZE_TCP
#define PACKET_MAX_SIZE_TCP					1460
#endif
#define PACKET_MAX_SIZE_UDP					1472

typedef uint16								PacketLength;				// max 65535
#define PACKET_LENGTH_SIZE					sizeof(PacketLength)

#define NETWORK_MESSAGE_ID_SIZE				sizeof(MessageID)
#define NETWORK_MESSAGE_LENGTH_SIZE			sizeof(MessageLength)
#define NETWORK_MESSAGE_LENGTH1_SIZE		sizeof(MessageLengthEx)
#define NETWORK_MESSAGE_MAX_SIZE			65535
#define NETWORK_MESSAGE_MAX_SIZE1			4294967295

// Available packet size for game content
#define GAME_PACKET_MAX_SIZE_TCP			PACKET_MAX_SIZE_TCP - NETWORK_MESSAGE_ID_SIZE - \
											NETWORK_MESSAGE_LENGTH_SIZE - ENCRYPTTION_WASTAGE_SIZE

/*
	Network message type: fixed-length or variable-length.
	For a custom length, supply it in the declaration inside
	NETWORK_INTERFACE_DECLARE_BEGIN.
*/
#ifndef NETWORK_FIXED_MESSAGE
#define NETWORK_FIXED_MESSAGE 0
#endif

#ifndef NETWORK_VARIABLE_MESSAGE
#define NETWORK_VARIABLE_MESSAGE -1
#endif

/*
	Maximum network MTU
*/

#define TCP_PACKET_MAX 1460

double getTimeSeconds();

inline float int82angle(int8 angle, bool half)
{
	float halfv = 128.f;
	if (half == true)
		halfv = 254.f;

	halfv = ((float)angle) * ((float)PI / halfv);
	return halfv;
}

inline bool almostEqual(float f1, float f2, float epsilon)
{
	return FMath::Abs(f1 - f2) < epsilon;
}

inline bool isNumeric(KBEngine::KBVar& v)
{
	return v.GetType() == EKBVarTypes::Bool || 
		v.GetType() == EKBVarTypes::Double ||
		v.GetType() == EKBVarTypes::Float ||
		v.GetType() == EKBVarTypes::Int8 ||
		v.GetType() == EKBVarTypes::Int16 ||
		v.GetType() == EKBVarTypes::Int32 ||
		v.GetType() == EKBVarTypes::Int64 ||
		v.GetType() == EKBVarTypes::UInt8 ||
		v.GetType() == EKBVarTypes::UInt16 ||
		v.GetType() == EKBVarTypes::UInt32 ||
		v.GetType() == EKBVarTypes::UInt64;
}

// UE4 scale unit converted to meters
#define UE4_SCALE_UNIT_TO_METER 100.f

// Convert a position (Vector3) from the KBE coordinate system to UE4
inline void KBPos2UE4Pos(FVector& UE4_POSITION, const FVector& KBE_POSITION)
{	
	// UE4 coordinates are in centimeters, KBE in meters, hence the conversion constant
	UE4_POSITION.Y = KBE_POSITION.X * UE4_SCALE_UNIT_TO_METER;
	UE4_POSITION.Z = KBE_POSITION.Y * UE4_SCALE_UNIT_TO_METER;
	UE4_POSITION.X = KBE_POSITION.Z * UE4_SCALE_UNIT_TO_METER;
}	

// Convert a position (Vector3) from the UE4 coordinate system to KBE
inline void UE4Pos2KBPos(FVector& KBE_POSITION, const FVector& UE4_POSITION)
{
	// UE4 coordinates are in centimeters, KBE in meters, hence the conversion constant
	KBE_POSITION.X = UE4_POSITION.Y / UE4_SCALE_UNIT_TO_METER;
	KBE_POSITION.Y = UE4_POSITION.Z / UE4_SCALE_UNIT_TO_METER;
	KBE_POSITION.Z = UE4_POSITION.X / UE4_SCALE_UNIT_TO_METER;
}

// Convert a KBE direction to a UE4 direction
inline void KBDir2UE4Dir(FRotator& UE4_DIRECTION, const FVector& KBE_DIRECTION)
{
	UE4_DIRECTION.Pitch = FMath::RadiansToDegrees<float>(KBE_DIRECTION.Y);
	UE4_DIRECTION.Yaw = FMath::RadiansToDegrees<float>(KBE_DIRECTION.Z);
	UE4_DIRECTION.Roll = FMath::RadiansToDegrees<float>(KBE_DIRECTION.X);
}

// Convert a UE4 direction to a KBE direction
inline void UE4Dir2KBDir(FVector& KBE_DIRECTION, const FRotator& UE4_DIRECTION)
{
	KBE_DIRECTION.Y = FMath::DegreesToRadians<float>(UE4_DIRECTION.Pitch);
	KBE_DIRECTION.Z = FMath::DegreesToRadians<float>(UE4_DIRECTION.Yaw);
	KBE_DIRECTION.X = FMath::DegreesToRadians<float>(UE4_DIRECTION.Roll);
}

UCLASS()
class KBENGINEPLUGINS_API AKBECommon : public AActor
{
	GENERATED_BODY()
	
public:	
	// Sets default values for this actor's properties
	AKBECommon();
	
};


