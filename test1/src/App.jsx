// src/App.jsx
import React from "react";
import { Auth0Provider } from "./auth/Auth0Provider";
import LoginButton from "./components/LoginButton";
import LogoutButton from "./components/LogoutButton";

function App() {
  return (
    <Auth0Provider
      domain={process.env.REACT_APP_AUTH0_DOMAIN}
      clientId={process.env.REACT_APP_AUTH0_CLIENT_ID}
      redirectUri={window.location.origin}
    >
      <div className="App">
        <h1>My App</h1>
        <LoginButton />
        <LogoutButton />
        {/* Add your existing routes/components here */}
      </div>
    </Auth0Provider>
  );
}

export default App;
