// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_PROXY_H
#define KBE_PROXY_H
	
#include "entity.h"
#include "data_downloads.h"
#include "common/common.h"
#include "helper/debug_helper.h"
#include "network/address.h"
#include "network/message_handler.h"
	
namespace KBEngine{


namespace Network
{
class Channel;
}

class ProxyForwarder;

#define LOG_ON_REJECT  0
#define LOG_ON_ACCEPT  1
#define LOG_ON_WAIT_FOR_DESTROY 2

class Proxy : public Entity
{
	/** 
		Subclassing: fill some py operations into the derived class.
	*/
	BASE_SCRIPT_HREADER(Proxy, Entity)

public:
	Proxy(ENTITY_ID id, const ScriptDefModule* pScriptModule);
	~Proxy();
	
	INLINE void addr(const Network::Address& address);
	INLINE const Network::Address& addr() const;

	typedef std::vector<Network::Bundle*> Bundles;
	bool pushBundle(Network::Bundle* pBundle);

	/**
		Push a message to the witness client
	*/
	bool sendToClient(const Network::MessageHandler& msgHandler, Network::Bundle* pBundle);
	bool sendToClient(Network::Bundle* pBundle, bool immediately = false);
	bool sendToClient(bool expectData = true);

	/**
		The script asks for the connection's rtt value
	*/
	double getRoundTripTime() const;
	DECLARE_PY_GET_MOTHOD(pyGetRoundTripTime);

	/** 
		This is the number of seconds since a packet from the client was last received. 
	*/
	double getTimeSinceHeardFromClient() const;
	DECLARE_PY_GET_MOTHOD(pyGetTimeSinceHeardFromClient);

	/**
		The script asks whether a client is bound to the proxy
	*/
	bool hasClient() const;
	DECLARE_PY_GET_MOTHOD(pyHasClient);

	/**
		Script requests the client address
	*/
	DECLARE_PY_GET_MOTHOD(pyClientAddr);

	/**
		Whether the entity is enabled
	*/
	INLINE bool clientEnabled() const;
	DECLARE_PY_GET_MOTHOD(pyGetClientEnabled);

	/**
		This entity has been enabled; the method is called after the client
		finishes initializing the corresponding entity
	*/
	void onClientEnabled(void);
	
	/**
		A data download task completed
	*/
	void onStreamComplete(int16 id, bool success);

	/**
		A logon attempt; when the normal logon failed, this interface is
		invoked for another try
	*/
	int32 onLogOnAttempt(const char* addr, uint32 port, const char* password);
	
	/**
		Initialize the client proxy's properties
	*/
	void initClientBasePropertys();
	void initClientCellPropertys();

	/**
		Called when the client socket tied to this entity is detected as
		disconnected
	*/
	void onClientDeath(void);
	
	/** Network interface
		Called when the cell of the entity this client is tied to is created
	*/
	void onClientGetCell(Network::Channel* pChannel, COMPONENT_ID componentID);

	/**
		Get the front-end type
	*/
	INLINE COMPONENT_CLIENT_TYPE getClientType() const;
	INLINE void setClientType(COMPONENT_CLIENT_TYPE ctype);
	DECLARE_PY_MOTHOD_ARG0(pyGetClientType);

	/**
		Disconnect the client
	*/
	DECLARE_PY_MOTHOD_ARG0(pyDisconnect);

	/**
		Get the front-end attached data
	*/
	INLINE const std::string& getLoginDatas();
	INLINE void setLoginDatas(const std::string& datas);
	
	INLINE const std::string& getCreateDatas();
	INLINE void setCreateDatas(const std::string& datas);

	DECLARE_PY_MOTHOD_ARG0(pyGetClientDatas);

	/**
		Every proxy gets a system-generated uuid after creation, used by the
		front end for identification on re-login
	*/
	INLINE uint64 rndUUID() const;
	INLINE void rndUUID(uint64 uid);

	/**
		Hand the client tied to this proxy over to another proxy
	*/
	void giveClientTo(Proxy* proxy);
	void onGiveClientTo(Network::Channel* lpChannel);
	void onGiveClientToFailure();
	DECLARE_PY_MOTHOD_ARG1(pyGiveClientTo, PyObject_ptr);

	/**
		File stream data download
	*/
	static PyObject* __py_pyStreamFileToClient(PyObject* self, PyObject* args);
	int16 streamFileToClient(PyObjectPtr objptr, 
		const std::string& descr = "", int16 id = -1);

	/**
		String stream data download
	*/
	static PyObject* __py_pyStreamStringToClient(PyObject* self, PyObject* args);
	int16 streamStringToClient(PyObjectPtr objptr, 
		const std::string& descr = "", int16 id = -1);

	/**
		A witness has been bound
	*/
	void onGetWitness();

	/**
		Kick the client off the server
	*/
	void kick();

	/**
		Get this proxy's client connection object
	*/
	Network::Channel* pChannel();

protected:
	uint64 rndUUID_;
	Network::Address addr_;
	DataDownloads dataDownloads_;

	bool clientEnabled_;

	// Bandwidth per second allowed for the client
	int32 bandwidthPerSecond_;

	// Communication encryption key, blowfish by default
	std::string encryptionKey;

	ProxyForwarder* pProxyForwarder_;

	COMPONENT_CLIENT_TYPE clientComponentType_;

	// Datas attached at login (not persisted)
	std::string loginDatas_;

	// Datas attached at registration (persisted permanently)
	std::string createDatas_;
};

}


#ifdef CODE_INLINE
#include "proxy.inl"
#endif

#endif // KBE_PROXY_H
