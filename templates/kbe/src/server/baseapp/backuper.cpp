// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com

#include "baseapp.h"
#include "backuper.h"
#include "server/serverconfig.h"
#include <random>

namespace KBEngine{
float backupPeriod = 0.0;

//-------------------------------------------------------------------------------------
Backuper::Backuper():
backupEntityIDs_(),
backupRemainder_(0.f)
{
}

//-------------------------------------------------------------------------------------
Backuper::~Backuper()
{
	backupEntityIDs_.clear();
}

//-------------------------------------------------------------------------------------
void Backuper::tick()
{
	int32 periodInTicks = (int32)secondsToTicks(ServerConfig::getSingleton().getBaseApp().backupPeriod, 0);
	if (periodInTicks == 0)
		return;

	// Process backed-up entities in batches here
	// Roughly: convert the configured backup period to ticks and back up a portion of entities each tick
	float numToBackUpFloat = float(Baseapp::getSingleton().pEntities()->size()) / periodInTicks + backupRemainder_;

	// Number of entities in this backup
	int numToBackUp = int(numToBackUpFloat);

	// Compute the amount lost due to precision
	backupRemainder_ = numToBackUpFloat - numToBackUp;

	// If the backup table is empty, generate a fresh one
	if (backupEntityIDs_.empty())
	{
		this->createBackupTable();
	}

	MemoryStream* s = MemoryStream::createPoolObject(OBJECTPOOL_POINT);

	while((numToBackUp > 0) && !backupEntityIDs_.empty())
	{
		Entity * pEntity = Baseapp::getSingleton().findEntity(backupEntityIDs_.back());
		backupEntityIDs_.pop_back();

		if (pEntity && backup(*pEntity, *s))
		{
			--numToBackUp;
		}

		s->clear(false);
	}

	MemoryStream::reclaimPoolObject(s);
}

//-------------------------------------------------------------------------------------
bool Backuper::backup(Entity& entity, MemoryStream& s)
{
	// Start writing the data to back up into the stream here
	entity.writeBackupData(&s);

	if(entity.shouldAutoBackup() == KBE_NEXT_ONLY)
		entity.shouldAutoBackup(0);

	return true;
}

//-------------------------------------------------------------------------------------
void Backuper::createBackupTable()
{
	backupEntityIDs_.clear();

	Entities<Entity>::ENTITYS_MAP::const_iterator iter = Baseapp::getSingleton().pEntities()->getEntities().begin();

	for(; iter != Baseapp::getSingleton().pEntities()->getEntities().end(); ++iter)
	{
		Entity* pEntity = static_cast<Entity*>(iter->second.get());

		if(pEntity->shouldAutoBackup() > 0)
			backupEntityIDs_.push_back(iter->first);
	}

	// Randomize the sequence
	std::shuffle(backupEntityIDs_.begin(), backupEntityIDs_.end(), std::mt19937(std::random_device{}()));
}

}
