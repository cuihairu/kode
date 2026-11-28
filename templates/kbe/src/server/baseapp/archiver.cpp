// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#include "baseapp.h"
#include "archiver.h"
#include "entity.h"
#include <random>

namespace KBEngine{

//-------------------------------------------------------------------------------------
Archiver::Archiver():
	archiveIndex_(INT_MAX),
	arEntityIDs_()
{
}

//-------------------------------------------------------------------------------------
Archiver::~Archiver()
{
}

//-------------------------------------------------------------------------------------
void Archiver::tick()
{
	int32 periodInTicks = (int32)secondsToTicks(ServerConfig::getSingleton().getBaseApp().archivePeriod, 0);
	if (periodInTicks == 0)
		return;

	if (archiveIndex_ >= periodInTicks)
	{
		this->createArchiveTable();
	}

	// Algorithm:
	// number of base entities * idx / tick period = one segment moved in the vector per tick
	// This segment is processed each gametick, smoothing the work across periodInTicks
	// If archiveIndex_ >= periodInTicks, generate a new random sequence
	size_t size = arEntityIDs_.size();
	size_t startIndex = size * (size_t)archiveIndex_ / (size_t)periodInTicks;

	++archiveIndex_;

	size_t endIndex = size * (size_t)archiveIndex_ / (size_t)periodInTicks;

	for (size_t i = startIndex; i < endIndex; ++i)
	{
		Entity* pEntity = Baseapp::getSingleton().findEntity(arEntityIDs_[i]);

		if(pEntity && pEntity->hasDB())
		{
			this->archive(*pEntity);
		}
	}
}

//-------------------------------------------------------------------------------------
void Archiver::archive(Entity& entity)
{
	entity.writeToDB(NULL, NULL, NULL);

	if(entity.shouldAutoArchive() == KBE_NEXT_ONLY)
		entity.shouldAutoArchive(0);
}

//-------------------------------------------------------------------------------------
void Archiver::createArchiveTable()
{
	archiveIndex_ = 0;
	arEntityIDs_.clear();

	Entities<Entity>::ENTITYS_MAP::const_iterator iter = Baseapp::getSingleton().pEntities()->getEntities().begin();

	for(; iter != Baseapp::getSingleton().pEntities()->getEntities().end(); ++iter)
	{
		Entity* pEntity = static_cast<Entity*>(iter->second.get());

		if(pEntity->hasDB() && pEntity->shouldAutoArchive() > 0)
		{
			arEntityIDs_.push_back(iter->first);
		}
	}

	// Randomize the sequence
	std::shuffle(arEntityIDs_.begin(), arEntityIDs_.end(), std::mt19937(std::random_device{}()));
}

}
