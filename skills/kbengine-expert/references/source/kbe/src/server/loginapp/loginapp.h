// Copyright 2008-2018 Yolo Technologies, Inc. All Rights Reserved. https://www.comblockengine.com


#ifndef KBE_LOGINAPP_H
#define KBE_LOGINAPP_H
	
// common include	
#include "server/kbemain.h"
#include "server/serverapp.h"
#include "server/idallocate.h"
#include "server/serverconfig.h"
#include "server/pendingLoginmgr.h"
#include "server/python_app.h"
#include "common/timer.h"
#include "network/endpoint.h"
	
namespace KBEngine{

class HTTPCBHandler;
class TelnetServer;

class Loginapp :	public PythonApp, 
					public Singleton<Loginapp>
{
public:
	enum TimeOutType
	{
		TIMEOUT_TICK = TIMEOUT_PYTHONAPP_MAX + 1
	};

	Loginapp(Network::EventDispatcher& dispatcher, 
		Network::NetworkInterface& ninterface, 
		COMPONENT_TYPE componentType,
		COMPONENT_ID componentID);

	~Loginapp();
	
	bool run();
	
	virtual void onChannelDeregister(Network::Channel * pChannel);

	virtual void handleTimeout(TimerHandle handle, void * arg);
	void handleMainTick();

	/* Initialization-related interfaces */
	bool initializeBegin();
	bool inInitialize();
	bool initializeEnd();
	void finalise();
	void onInstallPyModules();
	
	virtual void onShutdownBegin();
	virtual void onShutdownEnd();

	/** Signal handling
	*/
	virtual bool installSignals();
	virtual void onSignalled(int sigNum);

	virtual void onHello(Network::Channel* pChannel, 
		const std::string& verInfo, 
		const std::string& scriptVerInfo, 
		const std::string& encryptedKey);

	/** Network interface
		A client tells this app it is active.
	*/
	void onClientActiveTick(Network::Channel* pChannel);

	/** Network interface
		Create an account
	*/
	bool _createAccount(Network::Channel* pChannel, std::string& accountName, 
		std::string& password, std::string& datas, ACCOUNT_TYPE type = ACCOUNT_TYPE_NORMAL);
	void reqCreateAccount(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Create an email account
	*/
	void reqCreateMailAccount(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Create an account
	*/
	void onReqCreateAccountResult(Network::Channel* pChannel, MemoryStream& s);
	void onReqCreateMailAccountResult(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Request an account password reset (forgot password?)
	*/
	void reqAccountResetPassword(Network::Channel* pChannel, std::string& accountName);
	void onReqAccountResetPasswordCB(Network::Channel* pChannel, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code);

	/** Network interface
		dbmgr account activation reply
	*/
	void onAccountActivated(Network::Channel* pChannel, std::string& code, bool success);

	/** Network interface
		dbmgr account-bind-email reply
	*/
	void onAccountBindedEmail(Network::Channel* pChannel, std::string& code, bool success);

	/** Network interface
		dbmgr account password-reset reply
	*/
	void onAccountResetPassword(Network::Channel* pChannel, std::string& code, bool success);

	/** Network interface
		a baseapp requests email binding (the reply needs to locate loginapp's address)
	*/
	void onReqAccountBindEmailAllocCallbackLoginapp(Network::Channel* pChannel, COMPONENT_ID reqBaseappID, ENTITY_ID entityID, std::string& accountName, std::string& email,
		SERVER_ERROR_CODE failedcode, std::string& code);

	/** Network interface
		User logs in to the server
		clientType[COMPONENT_CLIENT_TYPE]: client kind (mobile, web, pcexe)
		clientData[str]: data attached by the client (anything, e.g. phone model, browser type)
		accountName[str]: account name
		password[str]: password
	*/
	void login(Network::Channel* pChannel, MemoryStream& s);

	/*
		Login failed
		failedcode: failure return code. NETWORK_ERR_SRV_NO_READY: server not ready,
									NETWORK_ERR_SRV_OVERLOAD: server overloaded,
									NETWORK_ERR_NAME_PASSWORD: wrong user name or password
	*/
	void _loginFailed(Network::Channel* pChannel, std::string& loginName, 
		SERVER_ERROR_CODE failedcode, std::string& datas, bool force = false);
	
	/** Network interface
		dbmgr account login check result
	*/
	void onLoginAccountQueryResultFromDbmgr(Network::Channel* pChannel, MemoryStream& s);

	/** Network interface
		Login gateway address returned by baseappmgr
	*/
	void onLoginAccountQueryBaseappAddrFromBaseappmgr(Network::Channel* pChannel, std::string& loginName, 
		std::string& accountName, std::string& addr, uint16 tcp_port, uint16 udp_port);


	/** Network interface
		dbmgr sends the initial information
		startGlobalOrder: global start order, covering the various components
		startGroupOrder: start order within the group, e.g. which of the baseapps started.
	*/
	void onDbmgrInitCompleted(Network::Channel* pChannel, COMPONENT_ORDER startGlobalOrder, 
		COMPONENT_ORDER startGroupOrder, const std::string& digest);

	/** Network interface
		Client protocol export
	*/
	void importClientMessages(Network::Channel* pChannel);

	/** Network interface
		Export error code descriptions
	*/
	void importServerErrorsDescr(Network::Channel* pChannel);

	/** Network interface
	Client SDK export
	*/
	void importClientSDK(Network::Channel* pChannel, MemoryStream& s);

	// Engine version mismatch
	virtual void onVersionNotMatch(Network::Channel* pChannel);

	// Engine script layer version mismatch
	virtual void onScriptVersionNotMatch(Network::Channel* pChannel);

	/** Network interface
		A baseapp synchronizes its initialization information
		startGlobalOrder: global start order, covering the various components
		startGroupOrder: start order within the group, e.g. which one starts among all baseapps.
	*/
	void onBaseappInitProgress(Network::Channel* pChannel, float progress);

protected:
	TimerHandle							mainProcessTimer_;

	// Records register-account requests that have not logged in yet
	PendingLoginMgr						pendingCreateMgr_;

	// Accounts logged in but not yet fully processed
	PendingLoginMgr						pendingLoginMgr_;

	std::string							digest_;

	HTTPCBHandler*						pHttpCBHandler;

	float								initProgress_;
	
	TelnetServer*						pTelnetServer_;
};

}

#endif // KBE_LOGINAPP_H
